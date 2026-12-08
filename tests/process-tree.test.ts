import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  getActiveManagedProcessCount,
  spawnManagedProcess,
  type ManagedProcess,
} from '../src/harness/process-tree.js';

const activeHandles: ManagedProcess[] = [];

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: unknown) {
    return error instanceof Error && 'code' in error && error.code !== 'ESRCH';
  }
}

async function waitFor(predicate: () => boolean, timeoutMs: number = 3_000): Promise<boolean> {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (predicate()) {
      return true;
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  return predicate();
}

afterEach(async () => {
  while (activeHandles.length > 0) {
    const handle = activeHandles.pop();
    if (handle !== undefined) {
      await handle.stop({ gracePeriodMs: 200, forceKillWaitMs: 500 });
    }
  }
});

describe('process-tree lifecycle', () => {
  it('terminates stubborn grandchildren that ignore SIGTERM and close stdio', async () => {
    let stdout = '';
    const script = [
      "const { spawn } = require('node:child_process');",
      'const g = spawn(process.execPath, ["-e", "process.on(\'SIGTERM\', () => {}); setInterval(() => {}, 1000);"], { stdio: "ignore" });',
      'console.log(g.pid);',
      'process.on("SIGTERM", () => {});',
      'setInterval(() => {}, 1000);',
    ].join(' ');

    const managed = spawnManagedProcess(process.execPath, ['-e', script], {
      cwd: process.cwd(),
      env: process.env,
      onStdout: (chunk) => {
        stdout += chunk.toString('utf8');
      },
    });
    activeHandles.push(managed);

    expect(await waitFor(() => /^\d+\s*$/.test(stdout.trim()))).toBe(true);
    const grandchildPid = Number(stdout.trim());
    expect(isPidAlive(grandchildPid)).toBe(true);

    // Concurrent stop() calls share the same shutdown and escalate SIGTERM -> SIGKILL.
    await Promise.all([
      managed.stop({ gracePeriodMs: 150, forceKillWaitMs: 1_000 }),
      managed.stop({ gracePeriodMs: 150, forceKillWaitMs: 1_000 }),
    ]);

    expect(await waitFor(() => !isPidAlive(grandchildPid), 2_000)).toBe(true);
    expect(getActiveManagedProcessCount()).toBe(0);
  });

  // POSIX-only: this test needs a grandchild that outlives its direct parent. On Windows the
  // unref'd grandchild is already gone once the direct child exits (checked by hand on Node 24),
  // and taskkill /T cannot find descendants of an exited PID, so there is nothing to reap.
  it.skipIf(process.platform === 'win32')(
    'reaps orphaned grandchildren even after the direct child has already exited and closed stdio',
    async () => {
      let stdout = '';
      const script = [
        "const { spawn } = require('node:child_process');",
        'const g = spawn(process.execPath, ["-e", "process.on(\'SIGTERM\', () => {}); setInterval(() => {}, 1000);"], { stdio: "ignore" });',
        'g.unref();',
        'console.log(g.pid);',
        'process.exit(0);',
      ].join(' ');

      const managed = spawnManagedProcess(process.execPath, ['-e', script], {
        cwd: process.cwd(),
        env: process.env,
        onStdout: (chunk) => {
          stdout += chunk.toString('utf8');
        },
      });
      activeHandles.push(managed);

      await managed.closePromise;
      const grandchildPid = Number(stdout.trim());
      expect(Number.isInteger(grandchildPid)).toBe(true);
      expect(isPidAlive(grandchildPid)).toBe(true);

      await managed.stop({ gracePeriodMs: 150, forceKillWaitMs: 1_000 });
      expect(await waitFor(() => !isPidAlive(grandchildPid), 2_000)).toBe(true);
      expect(getActiveManagedProcessCount()).toBe(0);
    },
  );

  it('registers at most one process-wide signal listener across concurrent children and cleans up when stopped', async () => {
    const baselineSigInt = process.listenerCount('SIGINT');
    const baselineSigTerm = process.listenerCount('SIGTERM');

    const p1 = spawnManagedProcess(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      cwd: process.cwd(),
      env: process.env,
    });
    const p2 = spawnManagedProcess(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      cwd: process.cwd(),
      env: process.env,
    });
    activeHandles.push(p1, p2);

    expect(getActiveManagedProcessCount()).toBe(2);
    expect(process.listenerCount('SIGINT')).toBe(baselineSigInt + 1);
    expect(process.listenerCount('SIGTERM')).toBe(baselineSigTerm + 1);

    await p1.stop({ gracePeriodMs: 200 });
    expect(getActiveManagedProcessCount()).toBe(1);
    expect(process.listenerCount('SIGINT')).toBe(baselineSigInt + 1);

    await p2.stop({ gracePeriodMs: 200 });
    expect(getActiveManagedProcessCount()).toBe(0);
    expect(process.listenerCount('SIGINT')).toBe(baselineSigInt);
    expect(process.listenerCount('SIGTERM')).toBe(baselineSigTerm);
  });

  it.skipIf(process.platform === 'win32')(
    'escalates double SIGINT cleanly without orphaning detached grandchildren',
    async () => {
      const modulePath = resolve(import.meta.dirname, '..', 'src', 'harness', 'process-tree.ts');
      const driver = [
        `import { spawnManagedProcess } from ${JSON.stringify(modulePath)};`,
        'const childScript = `',
        '  const { spawn } = require("node:child_process");',
        '  const g = spawn(process.execPath, ["-e", "process.on(\\\\"SIGTERM\\\\", () => {}); setInterval(() => {}, 1000);"], { stdio: "ignore" });',
        '  console.log("GPID:" + g.pid);',
        '  process.on("SIGTERM", () => {});',
        '  setInterval(() => {}, 1000);',
        '`;',
        'spawnManagedProcess(process.execPath, ["-e", childScript], {',
        '  cwd: process.cwd(),',
        '  env: process.env,',
        '  onStdout: (chunk) => process.stdout.write(chunk),',
        '});',
      ].join('\n');

      const tsxBin = resolve(import.meta.dirname, '..', 'node_modules', '.bin', 'tsx');
      const parent = spawn(tsxBin, ['-e', driver], {
        cwd: process.cwd(),
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      let out = '';
      parent.stdout.on('data', (chunk: Buffer) => {
        out += chunk.toString('utf8');
      });

      const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
        (resolveExit) => {
          parent.once('exit', (code, signal) => resolveExit({ code, signal }));
        },
      );

      expect(await waitFor(() => /GPID:\d+/.test(out), 5_000)).toBe(true);
      const match = /GPID:(\d+)/.exec(out);
      const grandchildPid = Number(match?.[1]);
      expect(isPidAlive(grandchildPid)).toBe(true);

      // First SIGINT begins graceful shutdown (5s grace); second SIGINT 100ms later must
      // force-kill the detached tree immediately instead of orphaning the grandchild.
      parent.kill('SIGINT');
      await new Promise((r) => setTimeout(r, 100));
      parent.kill('SIGINT');

      const exitResult = await exitPromise;
      expect(exitResult.signal === 'SIGINT' || exitResult.code === 130).toBe(true);
      expect(await waitFor(() => !isPidAlive(grandchildPid), 2_000)).toBe(true);
    },
    10_000,
  );
});
