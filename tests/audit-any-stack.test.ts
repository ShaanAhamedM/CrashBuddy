import { afterEach, describe, expect, it } from 'vitest';
import { runAudit } from '../src/core/audit-runner.js';
import type { AuditProgressEvent } from '../src/core/progress-events.js';
import type { CheckContext, CheckPlugin, CheckResult } from '../src/types/check.js';
import { cleanupTempDirs, createTempDir, writeFixtureFiles } from './helpers/fixtures.js';

afterEach(async () => {
  await cleanupTempDirs();
});

const SERVER_JS =
  "require('http').createServer((q,s)=>{s.setHeader('x-demo','1');s.end('app says hi')}).listen(process.env.PORT,'127.0.0.1')";

interface Seen {
  url?: string;
  status?: number;
  body?: string;
  hasLogs?: boolean;
  routes?: readonly string[];
}

/** A check that talks to the started app and records what it saw. */
function recorder(seen: Seen): CheckPlugin {
  return {
    id: 'runtime/recorder',
    name: 'Recorder',
    category: 'chaos',
    requiresServer: true,
    async run(ctx: CheckContext): Promise<CheckResult> {
      if (ctx.localUrl !== undefined) {
        seen.url = ctx.localUrl;
        const response = await fetch(ctx.localUrl);
        seen.status = response.status;
        seen.body = await response.text();
      }
      seen.hasLogs = ctx.serverLogs !== undefined;
      seen.routes = ctx.discoveredRoutes;
      return {
        id: 'runtime/recorder',
        passed: true,
        severity: 'info',
        summary: 'ok',
        evidence: '',
        durationMs: 1,
      };
    },
  };
}

function serverStage(events: readonly AuditProgressEvent[]): AuditProgressEvent[] {
  return events.filter((event) => event.type === 'stage' && event.stage === 'server');
}

async function run(files: Record<string, string>, seen: Seen, extra: { folders?: string[] } = {}) {
  const dir = await createTempDir();
  await writeFixtureFiles(dir, files);
  for (const folder of extra.folders ?? []) {
    await writeFixtureFiles(dir, { [`${folder}/.keep`]: '' });
  }
  const events: AuditProgressEvent[] = [];
  const warnings: string[] = [];
  const audit = await runAudit({
    targetDir: dir,
    browser: false,
    plugins: [recorder(seen)],
    onEvent: (event) => events.push(event),
    onWarn: (message) => warnings.push(message),
  });
  return { audit, events, warnings };
}

describe('runAudit starts projects that are not Next.js', () => {
  it('starts an Express project through its npm start script and stops it afterwards', async () => {
    const seen: Seen = {};
    const { audit, events, warnings } = await run(
      {
        'package.json': JSON.stringify({
          dependencies: { express: '4' },
          scripts: { start: 'node server.js' },
        }),
        'server.js': SERVER_JS,
      },
      seen,
      { folders: ['node_modules'] },
    );

    expect(warnings).toEqual([]);
    expect(seen.body).toBe('app says hi');
    expect(seen.hasLogs).toBe(true);
    expect(audit.effectiveUrl).toBe(seen.url);
    expect(
      serverStage(events).map((event) => (event.type === 'stage' ? event.status : '')),
    ).toEqual(['start', 'done']);
    await expect(fetch(seen.url ?? 'http://127.0.0.1:1')).rejects.toThrow();
  }, 60_000);

  it('uses the start command from crashbuddy.json for a stack CrashBuddy does not know', async () => {
    const seen: Seen = {};
    const { warnings } = await run(
      {
        'crashbuddy.json': JSON.stringify({ start: 'node server.js', startTimeoutSeconds: 30 }),
        'server.js': SERVER_JS,
        'notes.txt': 'not a recognised stack',
      },
      seen,
    );
    expect(warnings).toEqual([]);
    expect(seen.body).toBe('app says hi');
  }, 60_000);

  it('serves a plain HTML site with the built-in file server', async () => {
    const seen: Seen = {};
    const { warnings } = await run(
      { 'index.html': '<h1>static site</h1><a href="/about.html">about</a>', 'about.html': 'hi' },
      seen,
    );
    expect(warnings).toEqual([]);
    expect(seen.body).toContain('<h1>static site</h1>');
    // The crawl fills in the pages, so the checks have something to test on any stack.
    expect(seen.routes).toEqual(['/', '/about.html']);
  }, 30_000);

  it('keeps going with the file checks when the app cannot start, and says why', async () => {
    const seen: Seen = {};
    const { audit, events, warnings } = await run(
      {
        'package.json': JSON.stringify({
          dependencies: { express: '4' },
          scripts: { start: 'node server.js' },
        }),
        'server.js': "console.error('Error: cannot reach the database'); process.exit(1)",
      },
      seen,
      { folders: ['node_modules'] },
    );

    expect(seen.url).toBeUndefined();
    expect(audit.results).toHaveLength(1);
    expect(audit.effectiveUrl).toBeUndefined();
    const statuses = serverStage(events).map((event) =>
      event.type === 'stage' ? event.status : '',
    );
    expect(statuses).toEqual(['start', 'failed']);
    expect(warnings.join('')).toContain('could not start your app');
    expect(warnings.join('')).toContain('cannot reach the database');
  }, 60_000);

  it('explains how to fix packages that are not installed', async () => {
    const seen: Seen = {};
    const { warnings } = await run(
      {
        'package.json': JSON.stringify({
          dependencies: { express: '4' },
          scripts: { start: 'node server.js' },
        }),
      },
      seen,
    );
    expect(warnings.join('')).toContain('npm install');
  });

  it('does nothing, without a warning, for a folder with no recognised stack', async () => {
    const seen: Seen = {};
    const { events, warnings } = await run({ 'notes.txt': 'hello' }, seen);
    expect(warnings).toEqual([]);
    expect(serverStage(events)).toContainEqual({
      type: 'stage',
      stage: 'server',
      status: 'skipped',
      detail: 'no known web stack',
    });
  });

  it('stops with a clear message when crashbuddy.json is broken', async () => {
    const seen: Seen = {};
    await expect(run({ 'crashbuddy.json': '{ not json', 'index.html': 'x' }, seen)).rejects.toThrow(
      'crashbuddy.json: the file is not valid JSON',
    );
  });
});
