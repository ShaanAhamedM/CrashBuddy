import { throwIfAborted } from '../../core/abort.js';
import type { CheckContext, CheckPlugin, CheckResult } from '../../types/check.js';
import { buildFailResult, type ProjectFinding } from './findings.js';
import {
  filterProjectFiles,
  forEachBoundedFile,
  getBaseName,
  getExtension,
  isComposeFileName,
  isDockerfileName,
  isEnvTemplateName,
  isRealEnvFileName,
  iterateLines,
  makePassResult,
  makeSkippedResult,
} from './project-files.js';

const CHECK_ID = 'config/debug-mode-on';

/** File names that are meant for development only, where debug mode is normal. */
const DEV_ONLY_NAME_RE = /(?:^|[._-])(?:dev|development|local|test|testing|e2e)(?:[._-]|$)/i;

interface Rule {
  readonly pattern: RegExp;
  readonly severity: ProjectFinding['severity'];
  readonly text: string;
}

const ENV_AND_DEPLOY_RULES: readonly Rule[] = [
  {
    pattern: /\bFLASK_DEBUG\s*[=:]\s*["']?(?:1|true)\b/i,
    severity: 'high',
    text: 'FLASK_DEBUG is turned on',
  },
  {
    pattern: /\bFLASK_ENV\s*[=:]\s*["']?development\b/i,
    severity: 'high',
    text: 'FLASK_ENV is set to development',
  },
  {
    pattern: /^\s*(?:export\s+)?APP_DEBUG\s*=\s*["']?true\b/i,
    severity: 'high',
    text: 'APP_DEBUG is true (Laravel shows secrets in error pages)',
  },
  {
    pattern: /\bNODE_ENV(?:\s*[=:]\s*|\s+)["']?development\b/i,
    severity: 'medium',
    text: 'NODE_ENV is set to development',
  },
  {
    pattern: /\bASPNETCORE_ENVIRONMENT\s*[=:]\s*["']?Development\b/i,
    severity: 'medium',
    text: 'ASPNETCORE_ENVIRONMENT is Development',
  },
];

const PYTHON_RULES: readonly Rule[] = [
  {
    // Brackets inside the arguments are allowed, as in port=int(os.environ.get('PORT')).
    pattern: /\.run\s*\((?:[^()\n]|\([^()\n]*(?:\([^()\n]*\)[^()\n]*)*\))*\bdebug\s*=\s*True\b/,
    severity: 'high',
    text: 'Flask app.run(debug=True) enables the interactive debugger',
  },
];

const SPRING_RULE: Rule = {
  pattern: /management\.endpoints\.web\.exposure\.include\s*[=:]\s*["']?\*/,
  severity: 'medium',
  text: 'every Spring actuator endpoint is exposed',
};

function isDevOnly(baseName: string): boolean {
  return DEV_ONLY_NAME_RE.test(baseName);
}

function isDjangoSettings(relPath: string): boolean {
  const base = getBaseName(relPath).toLowerCase();
  return /^settings.*\.py$/.test(base) && !isDevOnly(base);
}

function isEnvLike(relPath: string): boolean {
  const base = getBaseName(relPath);
  return isRealEnvFileName(base) && !isEnvTemplateName(base) && !isDevOnly(base);
}

function isDeployFile(relPath: string): boolean {
  const base = getBaseName(relPath);
  const ext = getExtension(relPath);
  return (
    isDockerfileName(base) ||
    isComposeFileName(base) ||
    ext === 'sh' ||
    ext === 'yml' ||
    ext === 'yaml'
  );
}

function isRelevant(relPath: string): boolean {
  const base = getBaseName(relPath);
  const lower = relPath.toLowerCase();
  return (
    isDjangoSettings(relPath) ||
    isEnvLike(relPath) ||
    isDeployFile(relPath) ||
    getExtension(relPath) === 'py' ||
    lower === 'config/app.php' ||
    lower.endsWith('/config/app.php') ||
    lower.endsWith('config/environments/production.rb') ||
    (/\.properties$/i.test(base) && !isDevOnly(base))
  );
}

function inspectFile(relPath: string, content: string): ProjectFinding[] {
  const findings: ProjectFinding[] = [];
  const lower = relPath.toLowerCase();
  const base = getBaseName(relPath);

  const record = (line: number, rule: Rule): void => {
    findings.push({
      relPath,
      line,
      severity: rule.severity,
      message: `${relPath}:${String(line)}  ${rule.text}`,
    });
  };

  if (isDjangoSettings(relPath)) {
    let literalDebugLine: number | undefined;
    let dynamicDebug = false;
    iterateLines(content, (line, number) => {
      const match = /^\s*DEBUG\s*=\s*(.+?)\s*(?:#.*)?$/.exec(line);
      if (match?.[1] === undefined) {
        return;
      }
      if (/^True$/.test(match[1])) {
        literalDebugLine ??= number;
      } else if (!/^False$/.test(match[1])) {
        dynamicDebug = true;
      }
    });
    if (literalDebugLine !== undefined && !dynamicDebug) {
      record(literalDebugLine, {
        pattern: /./,
        severity: 'high',
        text: 'Django DEBUG = True shows secrets and code in error pages',
      });
    }
  }

  if (lower.endsWith('config/app.php')) {
    iterateLines(content, (line, number) => {
      if (/^\s*['"]debug['"]\s*=>\s*true\b/.test(line)) {
        record(number, {
          pattern: /./,
          severity: 'high',
          text: "Laravel 'debug' => true is hard-coded",
        });
      }
    });
  }

  if (lower.endsWith('config/environments/production.rb')) {
    iterateLines(content, (line, number) => {
      if (/^\s*config\.consider_all_requests_local\s*=\s*true\b/.test(line)) {
        record(number, {
          pattern: /./,
          severity: 'high',
          text: 'Rails production shows full error pages to everyone',
        });
      }
    });
  }

  if (getExtension(relPath) === 'py') {
    iterateLines(content, (line, number) => {
      for (const rule of PYTHON_RULES) {
        if (rule.pattern.test(line) && !line.trim().startsWith('#')) {
          record(number, rule);
        }
      }
    });
  }

  if (isEnvLike(relPath) || isDeployFile(relPath)) {
    iterateLines(content, (line, number) => {
      if (line.trim().startsWith('#')) {
        return;
      }
      for (const rule of ENV_AND_DEPLOY_RULES) {
        if (rule.pattern.test(line)) {
          record(number, rule);
        }
      }
    });
  }

  if (/\.(?:properties|ya?ml)$/i.test(base) && !isDevOnly(base)) {
    iterateLines(content, (line, number) => {
      if (SPRING_RULE.pattern.test(line)) {
        record(number, SPRING_RULE);
      }
    });
  }

  return findings;
}

/** Flags debug or development mode left on in settings, env and deploy files of any stack. */
export const debugModeOnCheck: CheckPlugin = {
  id: CHECK_ID,
  name: 'Debug mode left on',
  category: 'config',
  description:
    'Looks for Django, Flask, Laravel, Rails, Spring, ASP.NET and Node settings that leave debug mode on in production.',
  requiresServer: false,
  async run(ctx: CheckContext): Promise<CheckResult> {
    const startedAt = performance.now();
    if (ctx.discovery.stacks.length === 0) {
      return makeSkippedResult(CHECK_ID, startedAt, 'no known web stack detected');
    }
    const candidates = filterProjectFiles(ctx.discovery.projectFiles, isRelevant);
    const findings: ProjectFinding[] = [];
    const scan = await forEachBoundedFile(ctx, candidates, ({ relPath, content }) => {
      throwIfAborted(ctx.signal);
      findings.push(...inspectFile(relPath, content));
    });

    if (findings.length === 0) {
      return makePassResult(
        CHECK_ID,
        startedAt,
        'No debug mode left on.',
        `Checked ${String(scan.scannedCount)} settings, env and deploy file(s).`,
      );
    }
    return buildFailResult(findings, {
      id: CHECK_ID,
      startedAt,
      summary: `Found ${String(findings.length)} place(s) where debug or development mode is on.`,
      fixHint:
        'Turn debug off for production (for example DEBUG = False, APP_DEBUG=false, NODE_ENV=production) and read the value from an environment variable so each environment can choose.',
      partial: scan.partial,
    });
  },
};
