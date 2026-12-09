import { throwIfAborted } from '../../core/abort.js';
import type { CheckContext, CheckPlugin, CheckResult } from '../../types/check.js';
import { isPlaceholderSecret } from '../browser/secret-scanner.js';
import { buildFailResult, type ProjectFinding } from './findings.js';
import {
  filterProjectFiles,
  forEachBoundedFile,
  getBaseName,
  isComposeFileName,
  isDockerfileName,
  makePassResult,
  makeSkippedResult,
  splitLines,
} from './project-files.js';

const CHECK_ID = 'config/dockerfile-risks';

const SECRET_NAME_RE = /(?:^|_)(?:PASSWORD|PASSWD|SECRET|TOKEN|API_KEY|PRIVATE_KEY)(?:_|$)/i;
const PIPE_TO_SHELL_RE = /\b(?:curl|wget)\b[^|\n]*\|\s*(?:sudo\s+)?(?:ba|z|da)?sh\b/i;
const CHMOD_777_RE = /\bchmod\s+(?:-[A-Za-z]+\s+)*0?777\b/;
const DB_PORTS: ReadonlySet<string> = new Set(['5432', '3306', '6379', '27017', '9200']);
const PORT_MAPPING_RE =
  /^\s*-\s*["']?(?:(\d{1,3}(?:\.\d{1,3}){3}):)?(\d{2,5}):\d{2,5}(?:\/\w+)?["']?\s*(?:#.*)?$/;

interface Instruction {
  readonly line: number;
  readonly keyword: string;
  readonly args: string;
}

/** Joins `\` continuation lines and drops comments so each instruction is one entry. */
function parseInstructions(content: string): Instruction[] {
  const instructions: Instruction[] = [];
  let pending = '';
  let startLine = 0;
  const lines = splitLines(content);
  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index] ?? '';
    const trimmed = raw.trim();
    if (pending === '' && (trimmed === '' || trimmed.startsWith('#'))) {
      continue;
    }
    if (pending === '') {
      startLine = index + 1;
    }
    if (trimmed.endsWith('\\')) {
      pending += `${trimmed.slice(0, -1)} `;
      continue;
    }
    const full = `${pending}${trimmed}`.trim();
    pending = '';
    const match = /^([A-Za-z]+)\s*(.*)$/.exec(full);
    if (match?.[1] !== undefined) {
      instructions.push({ line: startLine, keyword: match[1].toUpperCase(), args: match[2] ?? '' });
    }
  }
  return instructions;
}

function unquote(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2 && (trimmed.startsWith('"') || trimmed.startsWith("'"))) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

/** Returns `[name, value]` pairs from `ENV`/`ARG` arguments in either `K=V K2=V2` or `K V` form. */
function parseNameValuePairs(keyword: string, args: string): Array<[string, string]> {
  if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(args)) {
    const pairs: Array<[string, string]> = [];
    const pairRe = /([A-Za-z_][A-Za-z0-9_]*)=("[^"]*"|'[^']*'|\S*)/g;
    for (const match of args.matchAll(pairRe)) {
      if (match[1] !== undefined) {
        pairs.push([match[1], unquote(match[2] ?? '')]);
      }
    }
    return pairs;
  }
  if (keyword === 'ENV') {
    const split = /^([A-Za-z_][A-Za-z0-9_]*)\s+(.*)$/.exec(args);
    if (split?.[1] !== undefined) {
      return [[split[1], unquote(split[2] ?? '')]];
    }
  }
  return [];
}

function inspectDockerfile(relPath: string, content: string): ProjectFinding[] {
  const findings: ProjectFinding[] = [];
  const add = (line: number, severity: ProjectFinding['severity'], text: string): void => {
    findings.push({ relPath, line, severity, message: `${relPath}:${String(line)}  ${text}` });
  };

  const instructions = parseInstructions(content);
  const aliases = new Set<string>();
  let fromCount = 0;
  let lastFromLine = 1;
  let finalUser: string | undefined;

  for (const instruction of instructions) {
    if (instruction.keyword === 'FROM') {
      fromCount += 1;
      lastFromLine = instruction.line;
      finalUser = undefined;
      const tokens = instruction.args.split(/\s+/).filter((token) => !token.startsWith('--'));
      const image = tokens[0] ?? '';
      const aliasIndex = tokens.findIndex((token) => token.toUpperCase() === 'AS');
      const alias = aliasIndex === -1 ? undefined : tokens[aliasIndex + 1];
      const isStageReference = aliases.has(image.toLowerCase());
      const lastSegment = image.slice(image.lastIndexOf('/') + 1);
      const hasDigest = image.includes('@');
      const tag = lastSegment.includes(':') ? lastSegment.slice(lastSegment.indexOf(':') + 1) : '';
      if (
        image !== '' &&
        image.toLowerCase() !== 'scratch' &&
        !isStageReference &&
        !image.includes('$') &&
        !hasDigest &&
        (tag === '' || tag.toLowerCase() === 'latest')
      ) {
        add(instruction.line, 'low', `base image "${image}" is not pinned to a version`);
      }
      if (alias !== undefined) {
        aliases.add(alias.toLowerCase());
      }
      continue;
    }
    if (instruction.keyword === 'USER') {
      finalUser = instruction.args.split(/\s+/)[0] ?? '';
      continue;
    }
    if (instruction.keyword === 'ADD' && /^(?:--\S+\s+)*https?:\/\//i.test(instruction.args)) {
      add(instruction.line, 'low', 'ADD downloads a remote URL; use curl with a checksum instead');
    }
    if (instruction.keyword === 'RUN') {
      if (PIPE_TO_SHELL_RE.test(instruction.args)) {
        add(instruction.line, 'medium', 'downloads a script and pipes it straight into a shell');
      }
      if (CHMOD_777_RE.test(instruction.args)) {
        add(instruction.line, 'medium', 'chmod 777 makes files writable by every user');
      }
    }
    if (instruction.keyword === 'ENV' || instruction.keyword === 'ARG') {
      for (const [name, value] of parseNameValuePairs(instruction.keyword, instruction.args)) {
        if (
          SECRET_NAME_RE.test(name) &&
          value !== '' &&
          !value.includes('$') &&
          !isPlaceholderSecret(value)
        ) {
          add(
            instruction.line,
            'high',
            `${instruction.keyword} ${name} stores a secret value in the image`,
          );
        }
      }
    }
  }

  if (fromCount > 0 && (finalUser === undefined || /^(?:root|0)(?::|$)/i.test(finalUser))) {
    add(
      lastFromLine,
      'medium',
      finalUser === undefined ? 'runs as root (no USER set)' : 'runs as root (USER root)',
    );
  }
  return findings;
}

function inspectCompose(relPath: string, content: string): ProjectFinding[] {
  const findings: ProjectFinding[] = [];
  const lines = splitLines(content);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    if (line.trim().startsWith('#')) {
      continue;
    }
    const number = index + 1;
    const add = (severity: ProjectFinding['severity'], text: string): void => {
      findings.push({
        relPath,
        line: number,
        severity,
        message: `${relPath}:${String(number)}  ${text}`,
      });
    };
    if (/^\s*privileged:\s*["']?true\b/i.test(line)) {
      add('high', 'container runs in privileged mode');
    }
    if (/^\s*network_mode:\s*["']?host\b/i.test(line)) {
      add('medium', 'container uses the host network');
    }
    const port = PORT_MAPPING_RE.exec(line);
    if (
      port?.[2] !== undefined &&
      DB_PORTS.has(port[2]) &&
      (port[1] === undefined || port[1] === '0.0.0.0')
    ) {
      add('medium', `database port ${port[2]} is published to every network interface`);
    }
  }
  return findings;
}

/** Flags risky Dockerfile and compose settings: root user, unpinned images, secrets, open ports. */
export const dockerfileRisksCheck: CheckPlugin = {
  id: CHECK_ID,
  name: 'Risky Docker settings',
  category: 'config',
  description:
    'Reads Dockerfiles and compose files for root users, unpinned images, baked-in secrets and exposed database ports.',
  requiresServer: false,
  async run(ctx: CheckContext): Promise<CheckResult> {
    const startedAt = performance.now();
    const dockerfiles = filterProjectFiles(ctx.discovery.projectFiles, (path) =>
      isDockerfileName(getBaseName(path)),
    );
    const composeFiles = filterProjectFiles(ctx.discovery.projectFiles, (path) =>
      isComposeFileName(getBaseName(path)),
    );
    if (dockerfiles.length === 0 && composeFiles.length === 0) {
      return makeSkippedResult(CHECK_ID, startedAt, 'no Dockerfile or compose file found');
    }

    const findings: ProjectFinding[] = [];
    const composeSet = new Set(composeFiles);
    const scan = await forEachBoundedFile(
      ctx,
      [...dockerfiles, ...composeFiles],
      ({ relPath, content }) => {
        throwIfAborted(ctx.signal);
        findings.push(
          ...(composeSet.has(relPath)
            ? inspectCompose(relPath, content)
            : inspectDockerfile(relPath, content)),
        );
      },
    );

    if (findings.length === 0) {
      return makePassResult(
        CHECK_ID,
        startedAt,
        'No risky Docker settings found.',
        `Checked ${String(dockerfiles.length)} Dockerfile(s) and ${String(composeFiles.length)} compose file(s).`,
      );
    }
    return buildFailResult(findings, {
      id: CHECK_ID,
      startedAt,
      summary: `Found ${String(findings.length)} risky Docker setting(s).`,
      fixHint:
        'Add a non-root USER, pin base images to a version, pass secrets at run time instead of ENV/ARG, and bind database ports to 127.0.0.1.',
      partial: scan.partial,
    });
  },
};
