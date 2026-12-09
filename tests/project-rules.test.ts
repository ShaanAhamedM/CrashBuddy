import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runAudit } from '../src/core/audit-runner.js';
import { loadProjectRules, PROJECT_RULES_FILE } from '../src/rules/project-rules.js';
import { cleanupTempDirs, createTempDir } from './helpers/fixtures.js';

afterEach(async () => {
  await cleanupTempDirs();
});

async function write(dir: string, path: string, content: string): Promise<void> {
  const full = join(dir, path);
  await mkdir(dirname(full), { recursive: true });
  await writeFile(full, content, 'utf8');
}

const GOOD_RULE = {
  id: 'no-console-log',
  title: 'console.log left in code',
  severity: 'low',
  files: ['.js'],
  pattern: '\\bconsole\\.log\\(',
  message: 'console.log should not ship',
  fix: 'Remove it or use the project logger.',
  examples: { bad: ["console.log('x');"], good: ["logger.info('x');"] },
};

async function projectWith(rules: unknown, extra: Record<string, string> = {}): Promise<string> {
  const dir = await createTempDir();
  await write(
    dir,
    PROJECT_RULES_FILE,
    typeof rules === 'string' ? rules : JSON.stringify({ rules }),
  );
  for (const [path, content] of Object.entries(extra)) {
    await write(dir, path, content);
  }
  return dir;
}

describe('loadProjectRules', () => {
  it('gives nothing, and no warning, when the project has no rules file', async () => {
    const dir = await createTempDir();
    expect(await loadProjectRules(dir)).toEqual({ plugins: [], warnings: [] });
  });

  it('turns each rule into a check with a custom- id in the right score area', async () => {
    const dir = await projectWith([
      GOOD_RULE,
      {
        ...GOOD_RULE,
        id: 'no-eval-calls',
        area: 'security',
        pattern: '\\beval\\(',
        examples: undefined,
      },
    ]);
    const { plugins, warnings } = await loadProjectRules(dir);
    expect(warnings).toEqual([]);
    expect(plugins.map((plugin) => plugin.id)).toEqual([
      'quality/custom-no-console-log',
      'config/custom-no-eval-calls',
    ]);
  });

  it('leaves out a bad rule with a plain warning and keeps the good ones', async () => {
    const dir = await projectWith([
      GOOD_RULE,
      { ...GOOD_RULE, id: 'bad-pattern', pattern: '(' },
      { ...GOOD_RULE, id: 'bad-severity', severity: 'urgent' },
      { ...GOOD_RULE, id: 'extra-field', colour: 'red' },
      { ...GOOD_RULE, id: 'dup-rule' },
      { ...GOOD_RULE, id: 'dup-rule' },
      'not an object',
    ]);
    const { plugins, warnings } = await loadProjectRules(dir);
    expect(plugins.map((plugin) => plugin.id)).toEqual([
      'quality/custom-no-console-log',
      'quality/custom-dup-rule',
    ]);
    expect(warnings).toHaveLength(5);
    expect(warnings.join('\n')).toContain('"bad-pattern"');
    expect(warnings.join('\n')).toContain('"bad-severity"');
    expect(warnings.join('\n')).toContain('unknown field "colour"');
    expect(warnings.join('\n')).toContain('this id is used twice');
    expect(warnings.join('\n')).toContain('number 7');
  });

  it('rejects a rule whose own examples do not behave', async () => {
    const dir = await projectWith([
      { ...GOOD_RULE, id: 'misses-bad', examples: { bad: ['nothing here'], good: [] } },
      { ...GOOD_RULE, id: 'flags-good', examples: { bad: [], good: ["console.log('x')"] } },
    ]);
    const { plugins, warnings } = await loadProjectRules(dir);
    expect(plugins).toEqual([]);
    expect(warnings.join('\n')).toContain('does not find the problem in its own bad example');
    expect(warnings.join('\n')).toContain('flags its own good example');
  });

  it('ignores a file that is not valid JSON or has the wrong shape', async () => {
    const broken = await loadProjectRules(await projectWith('{ not json'));
    expect(broken.plugins).toEqual([]);
    expect(broken.warnings[0]).toContain('not valid JSON');
    const wrongShape = await loadProjectRules(await projectWith('{"checks": []}'));
    expect(wrongShape.warnings[0]).toContain('must look like');
  });

  it('uses at most 50 rules and says so', async () => {
    const many = Array.from({ length: 52 }, (_, index) => ({
      ...GOOD_RULE,
      id: `rule-number-${String(index)}`,
    }));
    const { plugins, warnings } = await loadProjectRules(await projectWith(many));
    expect(plugins).toHaveLength(50);
    expect(warnings[0]).toContain('more than 50');
  });
});

describe('project rules in an audit', () => {
  it('finds the problem with file and line, and passes when it is fixed', async () => {
    const dir = await projectWith([GOOD_RULE], {
      'src/app.js': "const a = 1;\nconsole.log('debug');\n",
      'test/app.test.js': "console.log('fine in tests');\n",
    });
    const id = 'quality/custom-no-console-log';
    const messages: string[] = [];
    const audit = await runAudit({
      targetDir: dir,
      server: false,
      browser: false,
      onlyChecks: [id],
      onWarn: (message) => messages.push(message),
    });
    const result = audit.results.find((candidate) => candidate.id === id);
    expect(result?.passed).toBe(false);
    expect(result?.locations).toEqual([{ file: 'src/app.js', line: 2 }]);
    expect(messages).toEqual([]);

    await write(dir, 'src/app.js', "const a = 1;\nlogger.info('debug');\n");
    const fixed = await runAudit({
      targetDir: dir,
      server: false,
      browser: false,
      onlyChecks: [id],
    });
    expect(fixed.results.find((candidate) => candidate.id === id)?.passed).toBe(true);
  });

  it('shows warnings about a bad rules file but still runs the audit', async () => {
    const dir = await projectWith('{ not json', { 'a.js': 'export {};\n' });
    const messages: string[] = [];
    const audit = await runAudit({
      targetDir: dir,
      server: false,
      browser: false,
      onlyChecks: ['config/workspace-sanity'],
      onWarn: (message) => messages.push(message),
    });
    expect(audit.results).toHaveLength(1);
    expect(messages.join('')).toContain('crashbuddy.rules.json is not valid JSON');
  });
});
