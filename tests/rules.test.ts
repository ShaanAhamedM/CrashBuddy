import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_CHECK_PLUGINS } from '../src/checks/index.js';
import { getRegisteredCheckCatalog } from '../src/checks/catalog.js';
import { getScoreAreaForCheckId } from '../src/core/score-summary.js';
import { CheckRegistry } from '../src/core/registry.js';
import { discoverProject } from '../src/discovery/project.js';
import { compileRule, compileRules } from '../src/rules/compile.js';
import { ALL_RULES, COMPILED_RULES, RULE_CHECK_PLUGINS } from '../src/rules/index.js';
import type { Rule } from '../src/rules/rule-types.js';
import {
  IGNORE_MARKER,
  MAX_HITS_PER_RULE,
  MAX_LINE_LENGTH,
  isCommentLine,
  isLiveCode,
  isSkippedRulePath,
  scanContent,
} from '../src/rules/scan.js';
import type { CheckContext } from '../src/types/check.js';
import { cleanupTempDirs, createTempDir, writeFixtureFiles } from './helpers/fixtures.js';

afterEach(async () => {
  await cleanupTempDirs();
});

function sampleRule(overrides: Partial<Rule> = {}): Rule {
  return {
    id: 'sample-rule',
    area: 'security',
    title: 'Sample problem',
    description: 'Finds a sample problem.',
    severity: 'medium',
    files: ['.py'],
    pattern: 'BAD\\(',
    message: 'a sample problem',
    fix: 'Do the other thing.',
    examples: { bad: ['BAD(x)'], good: ['GOOD(x)'] },
    ...overrides,
  };
}

describe('every built-in rule proves itself with its examples', () => {
  it('has a good number of rules, each with a unique check id', () => {
    expect(ALL_RULES.length).toBeGreaterThanOrEqual(100);
    const ids = COMPILED_RULES.map((compiled) => compiled.checkId);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it.each(COMPILED_RULES.map((compiled) => [compiled.checkId, compiled] as const))(
    '%s: bad examples are found and good examples are left alone',
    (_checkId, compiled) => {
      const path = `src/example${compiled.rule.files[0] ?? '.txt'}`;
      for (const bad of compiled.rule.examples.bad) {
        expect(scanContent(compiled, path, bad), `should find a problem in: ${bad}`).not.toEqual(
          [],
        );
      }
      for (const good of compiled.rule.examples.good) {
        expect(scanContent(compiled, path, good), `should be clean: ${good}`).toEqual([]);
      }
    },
  );

  it('never makes a pattern that is slow on hostile lines', () => {
    const hostile = [
      'a'.repeat(MAX_LINE_LENGTH - 1),
      ' '.repeat(MAX_LINE_LENGTH - 1),
      '('.repeat(MAX_LINE_LENGTH - 1),
      '"'.repeat(MAX_LINE_LENGTH - 1),
      `exec(${'a+'.repeat(240)}`,
      `token=${"'".repeat(200)}`,
      `<script ${'src='.repeat(120)}`,
      `${'{!! $x '.repeat(60)}`,
    ];
    for (const compiled of COMPILED_RULES) {
      const startedAt = performance.now();
      for (const line of hostile) {
        scanContent(compiled, `x${compiled.rule.files[0] ?? ''}`, line);
      }
      const took = performance.now() - startedAt;
      expect(took, `${compiled.checkId} took ${took.toFixed(0)} ms`).toBeLessThan(100);
    }
  });

  it('registers one check per rule, in the right score area, without a server', () => {
    const catalog = getRegisteredCheckCatalog();
    for (const plugin of RULE_CHECK_PLUGINS) {
      const entry = catalog.find((candidate) => candidate.id === plugin.id);
      expect(entry, plugin.id).toBeDefined();
      expect(entry?.requiresServer).toBe(false);
      expect(entry?.description.length ?? 0).toBeGreaterThan(20);
    }
    expect(getScoreAreaForCheckId('config/js-eval-call')).toBe('security');
    expect(getScoreAreaForCheckId('reliability/py-requests-no-timeout')).toBe('reliability');
    expect(getScoreAreaForCheckId('quality/js-empty-catch')).toBe('quality');
    const ids = DEFAULT_CHECK_PLUGINS.map((plugin) => plugin.id);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe('compileRule', () => {
  it('accepts a good rule', () => {
    expect(compileRule(sampleRule()).checkId).toBe('config/sample-rule');
  });

  it.each([
    ['a bad id', { id: 'Not Valid' }],
    ['a pattern that does not compile', { pattern: '(' }],
    ['an empty pattern', { pattern: '' }],
    ['a pattern that is too long', { pattern: 'a'.repeat(401) }],
    ['a flag other than i', { flags: 'g' }],
    ['no file endings', { files: [] }],
    ['an upper-case file ending', { files: ['.PY'] }],
    ['a window without unless', { window: 3 }],
    ['a window that is too big', { window: 11, unless: 'x' }],
    ['no bad example', { examples: { bad: [], good: ['x'] } }],
    ['no good example', { examples: { bad: ['x'], good: [] } }],
    ['a message with a line break', { message: 'two\nlines' }],
    ['an empty fix', { fix: ' ' }],
  ] as const)('refuses %s', (_name, overrides) => {
    expect(() => compileRule(sampleRule(overrides as Partial<Rule>))).toThrow(/is not valid/);
  });

  it('refuses two rules that would become the same check', () => {
    expect(() => compileRules([sampleRule(), sampleRule()])).toThrow(/listed twice/);
  });

  it('puts the check in the area prefix', () => {
    expect(compileRule(sampleRule({ area: 'reliability' })).checkId).toBe(
      'reliability/sample-rule',
    );
    expect(compileRule(sampleRule({ area: 'quality' })).checkId).toBe('quality/sample-rule');
  });
});

describe('scanContent', () => {
  const compiled = compileRule(sampleRule());

  it('gives 1-based line numbers in order', () => {
    expect(scanContent(compiled, 'a.py', 'ok\nBAD(1)\nok\nBAD(2)')).toEqual([2, 4]);
  });

  it('handles Windows line endings', () => {
    expect(scanContent(compiled, 'a.py', 'ok\r\nBAD(1)\r\n')).toEqual([2]);
  });

  it('skips comment lines, judged by file type', () => {
    expect(scanContent(compiled, 'a.py', '# BAD(1)')).toEqual([]);
    expect(scanContent(compileRule(sampleRule({ files: ['.js'] })), 'a.js', '// BAD(1)')).toEqual(
      [],
    );
    expect(scanContent(compileRule(sampleRule({ files: ['.js'] })), 'a.js', ' * BAD(1)')).toEqual(
      [],
    );
    expect(
      scanContent(compileRule(sampleRule({ files: ['.js'] })), 'a.js', 'BAD(1) // note'),
    ).toEqual([1]);
    expect(isCommentLine('-- BAD', 'a.sql')).toBe(true);
    expect(isCommentLine('<!-- BAD', 'a.html')).toBe(true);
    expect(isCommentLine('{{-- BAD', 'a.blade.php')).toBe(true);
    expect(isCommentLine('# BAD', 'a.js')).toBe(false);
  });

  it(`skips a line marked ${IGNORE_MARKER}, on the line or the line above`, () => {
    expect(scanContent(compiled, 'a.py', `BAD(1)  # ${IGNORE_MARKER}`)).toEqual([]);
    expect(scanContent(compiled, 'a.py', `# ${IGNORE_MARKER}\nBAD(1)\nBAD(2)`)).toEqual([3]);
  });

  it('skips very long lines, which are usually minified code', () => {
    expect(scanContent(compiled, 'a.py', `BAD(${'x'.repeat(MAX_LINE_LENGTH)})`)).toEqual([]);
  });

  it('uses unless on the line, and on the lines after it when a window is set', () => {
    const near = compileRule(sampleRule({ unless: 'OK', window: 2 }));
    expect(scanContent(near, 'a.py', 'BAD(x)')).toEqual([1]);
    expect(scanContent(near, 'a.py', 'BAD(x, OK)')).toEqual([]);
    expect(scanContent(near, 'a.py', 'BAD(\n  x,\n  OK,\n)')).toEqual([]);
    expect(scanContent(near, 'a.py', 'BAD(\n  x,\n  y,\n  OK,\n)')).toEqual([1]);
  });

  it('uses requiresInFile and unlessInFile on the whole file', () => {
    const needs = compileRule(sampleRule({ requiresInFile: 'NEEDED' }));
    expect(scanContent(needs, 'a.py', 'BAD(x)')).toEqual([]);
    expect(scanContent(needs, 'a.py', 'NEEDED\nBAD(x)')).toEqual([2]);
    const without = compileRule(sampleRule({ unlessInFile: 'EXCUSE' }));
    expect(scanContent(without, 'a.py', 'BAD(x)')).toEqual([1]);
    expect(scanContent(without, 'a.py', 'EXCUSE\nBAD(x)')).toEqual([]);
  });

  it('keeps a limited number of hits per file', () => {
    const many = Array.from({ length: MAX_HITS_PER_RULE + 50 }, () => 'BAD(x)').join('\n');
    expect(scanContent(compiled, 'a.py', many)).toHaveLength(MAX_HITS_PER_RULE);
  });

  it('is case-insensitive only when the rule says so', () => {
    expect(scanContent(compiled, 'a.py', 'bad(x)')).toEqual([]);
    expect(scanContent(compileRule(sampleRule({ flags: 'i' })), 'a.py', 'bad(x)')).toEqual([1]);
  });
});

describe('isSkippedRulePath', () => {
  it.each([
    'tests/app.py',
    'src/__tests__/a.js',
    'app/spec/models/user_spec.rb',
    'test-fixtures/victim/app.js',
    'docs/example.php',
    'examples/server.js',
    'src/app.test.ts',
    'src/app.spec.tsx',
    'pkg/server_test.go',
    'tests/test_users.py',
    'db/migrations/001.sql',
  ])('skips %s', (path) => {
    expect(isSkippedRulePath(path)).toBe(true);
  });

  it.each(['src/app.py', 'app/models/user.rb', 'main.go', 'src/server.js', 'config/nginx.conf'])(
    'reads %s',
    (path) => {
      expect(isSkippedRulePath(path)).toBe(false);
    },
  );
});

async function contextFor(files: Record<string, string>): Promise<CheckContext> {
  const root = await createTempDir();
  await writeFixtureFiles(root, files);
  return { targetPath: root, discoveredRoutes: [], discovery: await discoverProject(root) };
}

function pluginById(id: string) {
  const plugin = RULE_CHECK_PLUGINS.find((candidate) => candidate.id === id);
  if (plugin === undefined) {
    throw new Error(`No rule check "${id}".`);
  }
  return plugin;
}

describe('rule checks on a real project folder', () => {
  const PROJECT = {
    'app/db.py':
      'import sqlite3\n\ndef find(cur, user_id):\n    cur.execute(f"SELECT * FROM users WHERE id = {user_id}")\n',
    'app/safe.py':
      'def find(cur, user_id):\n    cur.execute("SELECT * FROM users WHERE id = ?", (user_id,))\n',
    'tests/test_db.py': 'cur.execute(f"SELECT {x}")\n',
    'server.js': 'const a = 1;\n',
  };

  it('fails with the file and line, and leaves out the test file', async () => {
    const ctx = await contextFor(PROJECT);
    const result = await pluginById('config/py-sql-built-from-variables').run(ctx);
    expect(result.passed).toBe(false);
    expect(result.severity).toBe('high');
    expect(result.locations).toEqual([{ file: 'app/db.py', line: 4 }]);
    expect(result.summary).toContain('1 place');
    expect(result.fixHint).toContain('parameters');
    expect(result.evidence).toContain('app/db.py:4');
  });

  it('passes when the project is fine, and says how many files it read', async () => {
    const ctx = await contextFor({ 'app/safe.py': PROJECT['app/safe.py'] });
    const result = await pluginById('config/py-sql-built-from-variables').run(ctx);
    expect(result.passed).toBe(true);
    expect(result.skipped).not.toBe(true);
    expect(result.evidence).toContain('Checked 1 file');
  });

  it('is not part of a run for a project without that kind of file, but runs when asked for', async () => {
    const ctx = await contextFor({ 'server.js': 'const a = 1;\n' });
    const plugin = pluginById('config/py-sql-built-from-variables');
    expect(plugin.appliesTo?.(ctx)).toBe(false);

    const normal = new CheckRegistry();
    normal.register(plugin);
    expect(await normal.runAll(ctx)).toEqual([]);

    const asked = await normal.runAll(ctx, undefined, undefined, { runNotApplicable: true });
    expect(asked).toHaveLength(1);
    expect(asked[0]?.skipped).toBe(true);
    expect(asked[0]?.summary).toContain('.py');
  });

  it('reads each file once however many rules there are', async () => {
    const ctx = await contextFor(PROJECT);
    const registry = new CheckRegistry();
    for (const plugin of RULE_CHECK_PLUGINS) {
      registry.register(plugin);
    }
    const results = await registry.runAll(ctx);
    // Only Python and JavaScript rules apply to this project.
    expect(results.length).toBeGreaterThan(20);
    expect(results.length).toBeLessThan(RULE_CHECK_PLUGINS.length);
    expect(results.filter((result) => !result.passed).map((result) => result.id)).toEqual([
      'config/py-sql-built-from-variables',
    ]);
  });

  it('never repeats the matched text, which could be a secret', async () => {
    const secret = 'my-very-private-signing-secret';
    const ctx = await contextFor({
      'api/auth.js': `const token = jwt.sign({ id: 1 }, 'changeme'); // ${secret}\n`,
    });
    const result = await pluginById('config/js-jwt-weak-secret').run(ctx);
    expect(result.passed).toBe(false);
    expect(JSON.stringify(result)).not.toContain('changeme');
    expect(JSON.stringify(result)).not.toContain(secret);
  });

  it('respects crashbuddy-ignore in a real file', async () => {
    const ctx = await contextFor({
      'app/db.py': `cur.execute(f"SELECT {x}")  # ${IGNORE_MARKER}\n`,
    });
    const result = await pluginById('config/py-sql-built-from-variables').run(ctx);
    expect(result.passed).toBe(true);
  });

  it('finds the Blade and GitHub workflow rules by their file endings', async () => {
    const ctx = await contextFor({
      'resources/views/post.blade.php': '<div>{!! $post->body !!}</div>\n',
      '.github/workflows/ci.yml':
        'on: pull_request\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo "${{ github.event.pull_request.title }}"\n',
    });
    const blade = await pluginById('config/php-blade-unescaped-output').run(ctx);
    expect(blade.locations).toEqual([{ file: 'resources/views/post.blade.php', line: 1 }]);
    const workflow = await pluginById('config/gha-script-injection').run(ctx);
    expect(workflow.passed).toBe(false);
    expect(workflow.locations).toEqual([{ file: '.github/workflows/ci.yml', line: 6 }]);
  });
});

describe('strings and trailing comments are not code', () => {
  const evalRule = COMPILED_RULES.find((compiled) => compiled.checkId === 'config/js-eval-call');
  const pyEval = COMPILED_RULES.find((compiled) => compiled.checkId === 'config/py-eval-exec');
  if (evalRule === undefined || pyEval === undefined) {
    throw new Error('The eval rules are missing.');
  }

  it('ignores a match inside a quoted string', () => {
    expect(scanContent(evalRule, 'a.ts', 'summary: "Flags eval() and more",')).toEqual([]);
    expect(scanContent(evalRule, 'a.ts', "const hint = 'do not use eval(x)';")).toEqual([]);
    expect(scanContent(evalRule, 'a.ts', 'const hint = `no eval(x) here`;')).toEqual([]);
  });

  it('ignores a match after a trailing comment', () => {
    expect(scanContent(evalRule, 'a.ts', 'run(); // never eval(x)')).toEqual([]);
    expect(scanContent(pyEval, 'a.py', 'x = 1  # eval(y) is bad')).toEqual([]);
  });

  it('still finds real code before or after a string on the same line', () => {
    expect(scanContent(evalRule, 'a.ts', 'const a = "x"; eval(a);')).toEqual([1]);
    expect(scanContent(evalRule, 'a.ts', "const a = eval('1 + 1');")).toEqual([1]);
  });

  it('understands escaped quotes', () => {
    expect(scanContent(evalRule, 'a.ts', String.raw`const s = "a\" eval(x)";`)).toEqual([]);
    expect(scanContent(evalRule, 'a.ts', String.raw`const s = "a\\"; eval(x);`)).toEqual([1]);
  });

  it('uses the comment mark of the language', () => {
    expect(scanContent(pyEval, 'a.py', 'x = 4 // 2; eval(y)')).toEqual([1]);
    expect(isLiveCode('x = 1  // note eval(y)', 20, 'a.py')).toBe(true);
    expect(isLiveCode('x = 1  # note eval(y)', 18, 'a.py')).toBe(false);
  });

  it('does not guess in files that mix text and code', () => {
    expect(isLiveCode("<p>Don't <?= $_GET['x'] ?></p>", 10, 'page.php')).toBe(true);
    expect(isLiveCode('<script src="http://x">', 12, 'index.html')).toBe(true);
    expect(isLiveCode('image: "x:latest"', 8, 'deploy.yml')).toBe(true);
  });
});
