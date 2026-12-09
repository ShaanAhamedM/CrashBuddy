import { throwIfAborted } from '../../core/abort.js';
import type { CheckContext, CheckPlugin, CheckResult } from '../../types/check.js';
import { scanTextForSecrets } from '../browser/secret-scanner.js';
import { buildFailResult, type ProjectFinding } from './findings.js';
import {
  filterProjectFiles,
  forEachBoundedFile,
  getBaseName,
  getExtension,
  isDockerfileName,
  isEnvTemplateName,
  isLockfile,
  isMinifiedOrMapFile,
  isRealEnvFileName,
  iterateLines,
  makePassResult,
  makeSkippedResult,
} from './project-files.js';

const CHECK_ID = 'config/hardcoded-secrets';

const SCAN_EXTENSIONS: ReadonlySet<string> = new Set([
  'js',
  'ts',
  'jsx',
  'tsx',
  'mjs',
  'cjs',
  'py',
  'php',
  'rb',
  'go',
  'java',
  'kt',
  'cs',
  'json',
  'yml',
  'yaml',
  'toml',
  'ini',
  'cfg',
  'conf',
  'properties',
  'sh',
  'html',
  'vue',
  'svelte',
]);

const EXAMPLE_FOLDERS: ReadonlySet<string> = new Set([
  'test',
  'tests',
  '__tests__',
  'spec',
  'fixtures',
  'fixture',
  'examples',
  'example',
  'docs',
]);

const PRIVATE_KEY_BLOCK_RE =
  /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY(?: BLOCK)?-----/;

/** Lines longer than this are minified or generated and are not scanned. */
const MAX_LINE_LENGTH = 5000;

function isExamplePath(relPath: string): boolean {
  const segments = relPath.split('/');
  const folders = segments.slice(0, -1).map((segment) => segment.toLowerCase());
  return (
    folders.some((folder) => EXAMPLE_FOLDERS.has(folder)) ||
    /\.(?:test|spec)\.[a-z0-9]+$/i.test(relPath)
  );
}

function shouldScan(relPath: string): boolean {
  const base = getBaseName(relPath);
  if (isLockfile(relPath) || isMinifiedOrMapFile(relPath)) {
    return false;
  }
  // Real .env files are covered by config/committed-env-files; templates hold placeholders.
  if (isRealEnvFileName(base) || isEnvTemplateName(base)) {
    return false;
  }
  return isDockerfileName(base) || SCAN_EXTENSIONS.has(getExtension(relPath));
}

/** Looks for API keys, tokens and private keys written directly into source and config files. */
export const hardcodedSecretsCheck: CheckPlugin = {
  id: CHECK_ID,
  name: 'Hard-coded secrets',
  category: 'config',
  description:
    'Scans source and config files of any stack for API keys, tokens, database URLs and private keys.',
  requiresServer: false,
  async run(ctx: CheckContext): Promise<CheckResult> {
    const startedAt = performance.now();
    const candidates = filterProjectFiles(ctx.discovery.projectFiles, shouldScan);
    if (candidates.length === 0) {
      return makeSkippedResult(CHECK_ID, startedAt, 'no source or config files to scan');
    }

    const findings: ProjectFinding[] = [];
    let ignoredInExamples = 0;

    const scan = await forEachBoundedFile(ctx, candidates, ({ relPath, content }) => {
      const example = isExamplePath(relPath);
      iterateLines(content, (line, lineNumber) => {
        if (line.length > MAX_LINE_LENGTH) {
          return;
        }
        const found = scanTextForSecrets(line, `${relPath}:${String(lineNumber)}`);
        const messages = found.map(
          (secret) => `${relPath}:${String(lineNumber)}  ${secret.kind} (${secret.redacted})`,
        );
        if (found.length === 0 && PRIVATE_KEY_BLOCK_RE.test(line)) {
          messages.push(`${relPath}:${String(lineNumber)}  Private key block`);
        }
        for (const message of messages) {
          if (example) {
            ignoredInExamples += 1;
          } else {
            findings.push({ relPath, line: lineNumber, severity: 'critical', message });
          }
        }
      });
    });
    throwIfAborted(ctx.signal);

    const notes =
      ignoredInExamples > 0
        ? [`${String(ignoredInExamples)} finding(s) in test/example files were ignored.`]
        : [];

    if (findings.length === 0) {
      return makePassResult(
        CHECK_ID,
        startedAt,
        'No hard-coded secrets found.',
        [
          `Scanned ${String(scan.scannedCount)} file(s).`,
          ...notes,
          scan.partial ? 'Note: scan was partial because project file limits were reached.' : '',
        ]
          .filter((line) => line !== '')
          .join('\n'),
      );
    }

    return buildFailResult(findings, {
      id: CHECK_ID,
      startedAt,
      summary: `Found ${String(findings.length)} hard-coded secret(s) in project files.`,
      fixHint:
        'Move each secret into an environment variable or a secrets manager, remove it from the code, and rotate it because anyone with the code can already read it.',
      partial: scan.partial,
      extraNotes: notes,
    });
  },
};
