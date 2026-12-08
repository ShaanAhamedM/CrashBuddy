import { execFile, spawn } from 'node:child_process';
import { chmod, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_CHECK_PLUGINS } from '../src/checks/index.js';
import type { AuditRunOptions, AuditRunResult } from '../src/core/audit-runner.js';
import { createCrashTestMcpServer, installStdioStdoutGuard } from '../src/mcp/server.js';
import { createEmptyDiscovery } from '../src/types/discovery.js';
import { cleanupTempDirs, createTempDir, writeFixtureFiles } from './helpers/fixtures.js';

const execFileAsync = promisify(execFile);
const ROOT_DIR = resolve(import.meta.dirname, '..');
const VICTIM_APP_DIR = resolve(ROOT_DIR, 'test-fixtures', 'victim-app');
const DIST_CLI_PATH = resolve(ROOT_DIR, 'dist', 'cli.js');
const TSUP_CLI_PATH = resolve(ROOT_DIR, 'node_modules', 'tsup', 'dist', 'cli-default.js');

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseJsonRecord(jsonText: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(jsonText);
  if (!isPlainRecord(parsed)) {
    throw new Error('Expected JSON object.');
  }
  return parsed;
}

function extractTextBlocks(result: unknown): readonly string[] {
  if (!isPlainRecord(result)) {
    return [];
  }
  const content = result['content'];
  if (!Array.isArray(content)) {
    return [];
  }
  const texts: string[] = [];
  for (const block of content) {
    if (isPlainRecord(block) && block['type'] === 'text' && typeof block['text'] === 'string') {
      texts.push(block['text']);
    }
  }
  return texts;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: unknown) {
    if (error instanceof Error && 'code' in error && error.code === 'ESRCH') {
      return false;
    }
    return true;
  }
}

async function runCliSubprocess(
  args: readonly string[],
  entryPath: string = DIST_CLI_PATH,
): Promise<{ readonly exitCode: number | null; readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [entryPath, ...args], {
      cwd: ROOT_DIR,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.once('error', rejectRun);
    child.once('close', (code) => {
      resolveRun({ exitCode: code, stdout, stderr });
    });
  });
}

const activeClients: Client[] = [];

afterEach(async () => {
  await cleanupTempDirs();
  while (activeClients.length > 0) {
    const client = activeClients.pop();
    if (client !== undefined) {
      await client.close();
    }
  }
});

beforeAll(async () => {
  await execFileAsync(process.execPath, [TSUP_CLI_PATH], { cwd: ROOT_DIR });
}, 30_000);

describe('Step 6 CrashTest MCP server (InMemoryTransport)', () => {
  it('lists tools and executes crashtest_list_checks, crashtest_discover, crashtest_verify_check, and loopback-enforced crashtest_audit', async () => {
    const server = createCrashTestMcpServer();
    const client = new Client({ name: 'test-client', version: '0.1.0' });
    activeClients.push(client);

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const listed = await client.listTools();
      expect(listed.tools.map((tool) => tool.name).sort()).toEqual([
        'crashtest_audit',
        'crashtest_discover',
        'crashtest_list_checks',
        'crashtest_verify_check',
      ]);

      const checksRes = await client.callTool({ name: 'crashtest_list_checks', arguments: {} });
      expect(checksRes.isError).not.toBe(true);
      const checksJson = parseJsonRecord(extractTextBlocks(checksRes)[0] ?? '{}');
      const checksArr = checksJson['checks'];
      expect(Array.isArray(checksArr)).toBe(true);
      if (Array.isArray(checksArr)) {
        expect(checksArr).toHaveLength(DEFAULT_CHECK_PLUGINS.length);
      }

      const discoverRes = await client.callTool({
        name: 'crashtest_discover',
        arguments: { targetDir: VICTIM_APP_DIR },
      });
      expect(discoverRes.isError).not.toBe(true);
      const discoverText = extractTextBlocks(discoverRes)[0] ?? '';
      const discovery = parseJsonRecord(discoverText);
      expect(discovery['isNextJs']).toBe(true);
      expect(discovery['proxyFile']).toBe('src/proxy.ts');
      const envFiles = discovery['envFiles'];
      expect(Array.isArray(envFiles)).toBe(true);
      if (Array.isArray(envFiles) && isPlainRecord(envFiles[0])) {
        expect(envFiles[0]['keys']).toContain('NEXT_PUBLIC_STRIPE_SECRET_KEY');
      }
      expect(discoverText).not.toContain('sk_live_FAKE_CRASHTEST_KEY_12345');

      const verifyRes = await client.callTool({
        name: 'crashtest_verify_check',
        arguments: {
          targetDir: VICTIM_APP_DIR,
          checkId: 'config/leaked-client-secrets',
          noServer: true,
          noBrowser: true,
        },
      });
      expect(verifyRes.isError).not.toBe(true);
      const verifyBlocks = extractTextBlocks(verifyRes);
      expect(verifyBlocks).toHaveLength(2);

      const verifyJson = parseJsonRecord(verifyBlocks[0] ?? '{}');
      expect(verifyJson['checkId']).toBe('config/leaked-client-secrets');
      expect(verifyJson['launchGate']).toBe('FAIL');
      const verifyResult = verifyJson['result'];
      expect(isPlainRecord(verifyResult)).toBe(true);
      if (isPlainRecord(verifyResult)) {
        expect(verifyResult['passed']).toBe(false);
        expect(verifyResult['evidence']).toContain('NEXT_PUBLIC_STRIPE_SECRET_KEY');
      }
      expect(verifyBlocks[0]).not.toContain('sk_live_FAKE_CRASHTEST_KEY_12345');
      expect(verifyBlocks[1]).toContain('# CrashTest Fix Dossier');
      expect(verifyBlocks[1]).toContain('--only config/leaked-client-secrets');
      expect(verifyBlocks[1]).not.toContain('--force-build');

      // Ensure remote load checks remain strictly blocked even when remote URL supplied via MCP
      const auditRemoteRes = await client.callTool({
        name: 'crashtest_audit',
        arguments: {
          targetDir: VICTIM_APP_DIR,
          onlyChecks: ['concurrency/missing-rate-limit'],
          url: 'https://example.com',
          noServer: true,
          noBrowser: true,
        },
      });
      expect(auditRemoteRes.isError).not.toBe(true);
      const remoteJson = parseJsonRecord(extractTextBlocks(auditRemoteRes)[0] ?? '{}');
      const scorecard = remoteJson['scorecard'];
      expect(isPlainRecord(scorecard)).toBe(true);
      if (isPlainRecord(scorecard)) {
        expect(scorecard['skipped']).toBe(1);
      }
      const remoteResults = remoteJson['results'];
      expect(Array.isArray(remoteResults)).toBe(true);
      if (Array.isArray(remoteResults) && isPlainRecord(remoteResults[0])) {
        expect(remoteResults[0]['skipped']).toBe(true);
        expect(remoteResults[0]['summary']).toContain('remote host');
      }

      const badRes = await client.callTool({
        name: 'crashtest_verify_check',
        arguments: { targetDir: VICTIM_APP_DIR, checkId: 'unknown/check-id' },
      });
      expect(badRes.isError).toBe(true);
      expect(extractTextBlocks(badRes)[0]).toContain('Unknown check ID(s)');
    } finally {
      await server.close();
    }
  }, 30_000);

  it('rejects invalid MCP targetDir, checkId comma bypasses, empty onlyChecks, and file:// or metadata SSRF URLs without leaking credentials', async () => {
    const tmpDir = await createTempDir();
    await writeFixtureFiles(tmpDir, { 'file.txt': 'hello' });
    const regularFile = join(tmpDir, 'file.txt');
    const missingDir = join(tmpDir, 'no-such-dir');

    const server = createCrashTestMcpServer();
    const client = new Client({ name: 'validation-client', version: '0.1.0' });
    activeClients.push(client);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const missingDiscover = await client.callTool({
        name: 'crashtest_discover',
        arguments: { targetDir: missingDir },
      });
      expect(missingDiscover.isError).toBe(true);
      expect(extractTextBlocks(missingDiscover)[0]).toContain('does not exist');

      const fileDiscover = await client.callTool({
        name: 'crashtest_discover',
        arguments: { targetDir: regularFile },
      });
      expect(fileDiscover.isError).toBe(true);
      expect(extractTextBlocks(fileDiscover)[0]).toContain('not a directory');

      const nulTarget = await client.callTool({
        name: 'crashtest_audit',
        arguments: { targetDir: `${tmpDir}\0evil` },
      });
      expect(nulTarget.isError).toBe(true);
      expect(extractTextBlocks(nulTarget)[0]).toContain('control or NUL');

      const trailingCommaCheckId = await client.callTool({
        name: 'crashtest_verify_check',
        arguments: { targetDir: VICTIM_APP_DIR, checkId: 'config/leaked-client-secrets,' },
      });
      expect(trailingCommaCheckId.isError).toBe(true);
      expect(extractTextBlocks(trailingCommaCheckId)[0]).toContain('without commas or whitespace');

      const emptyOnlyChecks = await client.callTool({
        name: 'crashtest_audit',
        arguments: { targetDir: VICTIM_APP_DIR, onlyChecks: [] },
      });
      expect(emptyOnlyChecks.isError).toBe(true);
      expect(extractTextBlocks(emptyOnlyChecks)[0]).toContain('at least one check ID');

      const fileUrlRes = await client.callTool({
        name: 'crashtest_audit',
        arguments: { targetDir: VICTIM_APP_DIR, url: 'file:///etc/passwd', noServer: true },
      });
      expect(fileUrlRes.isError).toBe(true);
      expect(extractTextBlocks(fileUrlRes)[0]).toContain('Unsupported protocol');

      const metadataUrlRes = await client.callTool({
        name: 'crashtest_audit',
        arguments: {
          targetDir: VICTIM_APP_DIR,
          url: 'http://169.254.169.254/latest/meta-data/',
          noServer: true,
        },
      });
      expect(metadataUrlRes.isError).toBe(true);
      expect(extractTextBlocks(metadataUrlRes)[0]).toContain('blocked cloud metadata host');

      const credUrlRes = await client.callTool({
        name: 'crashtest_audit',
        arguments: {
          targetDir: VICTIM_APP_DIR,
          url: 'http://alice:mcp_secret_url_pw_999@127.0.0.1:3000/?api_key=mcp_qp_secret_888',
          noServer: true,
        },
      });
      expect(credUrlRes.isError).toBe(true);
      const credErrText = extractTextBlocks(credUrlRes)[0] ?? '';
      expect(credErrText).toContain('must not embed credentials');
      expect(credErrText).not.toContain('mcp_secret_url_pw_999');
      expect(credErrText).not.toContain('mcp_qp_secret_888');
    } finally {
      await server.close();
    }
  });

  it('serializes concurrent MCP audits strictly in FIFO order, cancels queued calls cleanly, and aborts in-flight audits on disconnect', async () => {
    let activeCount = 0;
    let maxConcurrent = 0;
    const startedOrder: string[] = [];
    const abortedChecks: string[] = [];
    let firstAuditStarted: (() => void) | undefined;
    const firstStartedPromise = new Promise<void>((res) => {
      firstAuditStarted = res;
    });
    let releaseFirstAudit: (() => void) | undefined;
    const firstReleasePromise = new Promise<void>((res) => {
      releaseFirstAudit = res;
    });

    const mockRunAudit = async (options: AuditRunOptions): Promise<AuditRunResult> => {
      const checkId = options.onlyChecks?.[0] ?? 'full';
      activeCount += 1;
      maxConcurrent = Math.max(maxConcurrent, activeCount);
      startedOrder.push(checkId);
      if (checkId === 'config/leaked-client-secrets') {
        firstAuditStarted?.();
      }

      try {
        await new Promise<void>((resolveWait, rejectWait) => {
          const onAbort = (): void => {
            abortedChecks.push(checkId);
            rejectWait(new Error(`aborted:${checkId}`));
          };
          if (options.signal?.aborted === true) {
            onAbort();
            return;
          }
          options.signal?.addEventListener('abort', onAbort, { once: true });

          if (checkId === 'config/leaked-client-secrets') {
            void firstReleasePromise.then(() => {
              options.signal?.removeEventListener('abort', onAbort);
              resolveWait();
            });
          } else {
            const timer = setTimeout(() => {
              options.signal?.removeEventListener('abort', onAbort);
              resolveWait();
            }, 30);
            timer.unref();
          }
        });

        return {
          targetPath: options.targetDir,
          discovery: createEmptyDiscovery(options.targetDir),
          results: [
            {
              id: checkId,
              passed: true,
              severity: 'info',
              summary: 'ok',
              evidence: 'ok',
              durationMs: 1,
            },
          ],
          launchGatePassed: true,
          cleanupFailed: false,
          durationMs: 1,
        };
      } finally {
        activeCount -= 1;
      }
    };

    const server = createCrashTestMcpServer({ runAuditImpl: mockRunAudit });
    const client = new Client({ name: 'concurrency-client', version: '0.1.0' });
    activeClients.push(client);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      // Launch 3 concurrent calls: call1 holds the queue, call2 is cancelled while queued, call3 runs after call1.
      const call1 = client.callTool({
        name: 'crashtest_verify_check',
        arguments: {
          targetDir: VICTIM_APP_DIR,
          checkId: 'config/leaked-client-secrets',
          noServer: true,
          noBrowser: true,
        },
      });
      await firstStartedPromise;

      // Read-only crashtest_list_checks MUST NOT be blocked while an audit holds the queue.
      const listWhileBusy = await client.callTool({ name: 'crashtest_list_checks', arguments: {} });
      expect(listWhileBusy.isError).not.toBe(true);

      const cancelCall2 = new AbortController();
      const call2 = client.callTool(
        {
          name: 'crashtest_verify_check',
          arguments: {
            targetDir: VICTIM_APP_DIR,
            checkId: 'config/cors-and-headers',
            noServer: true,
            noBrowser: true,
          },
        },
        undefined,
        { signal: cancelCall2.signal },
      );

      const call3 = client.callTool({
        name: 'crashtest_verify_check',
        arguments: {
          targetDir: VICTIM_APP_DIR,
          checkId: 'config/workspace-sanity',
          noServer: true,
          noBrowser: true,
        },
      });

      // Cancel call2 while it is waiting in the FIFO queue.
      cancelCall2.abort();
      await expect(call2).rejects.toThrow();

      // Release call1 so call3 runs cleanly after call1 finishes.
      releaseFirstAudit?.();
      const [res1, res3] = await Promise.all([call1, call3]);
      expect(res1.isError).not.toBe(true);
      expect(res3.isError).not.toBe(true);

      expect(maxConcurrent).toBe(1);
      expect(startedOrder).toEqual(['config/leaked-client-secrets', 'config/workspace-sanity']);

      // Now test abrupt transport disconnect mid-audit: closing server must abort active work cleanly.
      let hangStarted: (() => void) | undefined;
      const hangStartedPromise = new Promise<void>((res) => {
        hangStarted = res;
      });
      const disconnectServer = createCrashTestMcpServer({
        runAuditImpl: async (options: AuditRunOptions): Promise<AuditRunResult> => {
          hangStarted?.();
          await new Promise<void>((_resolve, reject) => {
            options.signal?.addEventListener(
              'abort',
              () => {
                abortedChecks.push('disconnect-check');
                reject(new Error('transport disconnected'));
              },
              { once: true },
            );
          });
          throw new Error('unreachable');
        },
      });
      const disconnectClient = new Client({ name: 'disconnect-client', version: '0.1.0' });
      const [c2, s2] = InMemoryTransport.createLinkedPair();
      await Promise.all([disconnectServer.connect(s2), disconnectClient.connect(c2)]);

      const inflight = disconnectClient
        .callTool({
          name: 'crashtest_verify_check',
          arguments: {
            targetDir: VICTIM_APP_DIR,
            checkId: 'config/workspace-sanity',
            noServer: true,
            noBrowser: true,
          },
        })
        .catch(() => undefined);

      await hangStartedPromise;
      await disconnectServer.close();
      await disconnectClient.close();
      await inflight;

      expect(abortedChecks).toContain('disconnect-check');
    } finally {
      await server.close();
    }
  }, 20_000);

  it('documents forceBuild for post-edit rebuilds in MCP tool schemas and defaults crashtest_verify_check rebuilds by check server need', async () => {
    const capturedOptions: AuditRunOptions[] = [];
    const mockRunAudit = async (options: AuditRunOptions): Promise<AuditRunResult> => {
      capturedOptions.push(options);
      const checkId = options.onlyChecks?.[0] ?? 'auth/open-admin-routes';
      return {
        targetPath: options.targetDir,
        discovery: createEmptyDiscovery(options.targetDir),
        results: [
          {
            id: checkId,
            passed: false,
            severity: 'high',
            summary: 'Mock failure for dossier verification',
            evidence: 'Mock evidence',
            affectedTarget: '/admin',
            fixHint: 'Fix the issue.',
            durationMs: 1,
          },
        ],
        launchGatePassed: false,
        cleanupFailed: false,
        durationMs: 1,
      };
    };

    const server = createCrashTestMcpServer({ runAuditImpl: mockRunAudit });
    const client = new Client({ name: 'force-build-client', version: '0.1.0' });
    activeClients.push(client);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const listed = await client.listTools();
      const auditTool = listed.tools.find((t) => t.name === 'crashtest_audit');
      const verifyTool = listed.tools.find((t) => t.name === 'crashtest_verify_check');
      expect(auditTool).toBeDefined();
      expect(verifyTool).toBeDefined();

      // Tool descriptions and forceBuild parameter descriptions must instruct AI agents to pass forceBuild: true after editing code.
      expect(auditTool?.description).toMatch(/forceBuild:\s*true/i);
      expect(auditTool?.description).toMatch(/editing code/i);
      expect(verifyTool?.description).toMatch(/forceBuild:\s*true/i);
      expect(verifyTool?.description).toMatch(/editing code/i);

      const auditProps = isPlainRecord(auditTool?.inputSchema?.properties)
        ? auditTool.inputSchema.properties
        : undefined;
      const auditForceBuildProp = isPlainRecord(auditProps?.['forceBuild'])
        ? auditProps['forceBuild']
        : undefined;
      expect(typeof auditForceBuildProp?.['description']).toBe('string');
      expect(String(auditForceBuildProp?.['description'])).toMatch(/forceBuild:\s*true/i);
      expect(String(auditForceBuildProp?.['description'])).toMatch(/editing code/i);

      const verifyProps = isPlainRecord(verifyTool?.inputSchema?.properties)
        ? verifyTool.inputSchema.properties
        : undefined;
      const verifyForceBuildProp = isPlainRecord(verifyProps?.['forceBuild'])
        ? verifyProps['forceBuild']
        : undefined;
      expect(typeof verifyForceBuildProp?.['description']).toBe('string');
      expect(String(verifyForceBuildProp?.['description'])).toMatch(/forceBuild:\s*true/i);
      expect(String(verifyForceBuildProp?.['description'])).toMatch(/editing code/i);

      // 1. Server-needing check via crashtest_verify_check defaults forceBuild to true and includes --force-build in dossier.
      const verifyServerRes = await client.callTool({
        name: 'crashtest_verify_check',
        arguments: {
          targetDir: VICTIM_APP_DIR,
          checkId: 'auth/open-admin-routes',
        },
      });
      expect(verifyServerRes.isError).not.toBe(true);
      expect(capturedOptions[0]?.forceBuild).toBe(true);
      expect(extractTextBlocks(verifyServerRes)[1]).toContain(
        '--only auth/open-admin-routes --force-build',
      );

      // 2. Explicit forceBuild: false overrides the rebuild default.
      const verifyOptOutRes = await client.callTool({
        name: 'crashtest_verify_check',
        arguments: {
          targetDir: VICTIM_APP_DIR,
          checkId: 'auth/open-admin-routes',
          forceBuild: false,
        },
      });
      expect(verifyOptOutRes.isError).not.toBe(true);
      expect(capturedOptions[1]?.forceBuild).toBe(false);

      // 3. Static check via crashtest_verify_check defaults forceBuild to false and omits --force-build in dossier.
      const verifyStaticRes = await client.callTool({
        name: 'crashtest_verify_check',
        arguments: {
          targetDir: VICTIM_APP_DIR,
          checkId: 'config/leaked-client-secrets',
        },
      });
      expect(verifyStaticRes.isError).not.toBe(true);
      expect(capturedOptions[2]?.forceBuild).toBe(false);
      expect(extractTextBlocks(verifyStaticRes)[1]).toContain('--only config/leaked-client-secrets');
      expect(extractTextBlocks(verifyStaticRes)[1]).not.toContain('--force-build');

      // 4. Server-needing check with noServer: true defaults forceBuild to false.
      const verifyNoServerRes = await client.callTool({
        name: 'crashtest_verify_check',
        arguments: {
          targetDir: VICTIM_APP_DIR,
          checkId: 'auth/open-admin-routes',
          noServer: true,
        },
      });
      expect(verifyNoServerRes.isError).not.toBe(true);
      expect(capturedOptions[3]?.forceBuild).toBe(false);
      expect(extractTextBlocks(verifyNoServerRes)[1]).not.toContain('--force-build');

      // 5. crashtest_audit leaves forceBuild unset unless requested, and forwards forceBuild: true when provided.
      const auditDefaultRes = await client.callTool({
        name: 'crashtest_audit',
        arguments: {
          targetDir: VICTIM_APP_DIR,
          onlyChecks: ['auth/open-admin-routes'],
        },
      });
      expect(auditDefaultRes.isError).not.toBe(true);
      expect(capturedOptions[4]?.forceBuild).toBeUndefined();

      const auditRebuildRes = await client.callTool({
        name: 'crashtest_audit',
        arguments: {
          targetDir: VICTIM_APP_DIR,
          onlyChecks: ['auth/open-admin-routes'],
          forceBuild: true,
        },
      });
      expect(auditRebuildRes.isError).not.toBe(true);
      expect(capturedOptions[5]?.forceBuild).toBe(true);
    } finally {
      await server.close();
    }
  });

  it('plumbs external url into crashtest_audit Fix Dossier re-check commands without --force-build and scrubs query/fragment', async () => {
    const mockRunAudit = async (options: AuditRunOptions): Promise<AuditRunResult> => {
      const checkId = options.onlyChecks?.[0] ?? 'auth/open-admin-routes';
      return {
        targetPath: options.targetDir,
        ...(options.url !== undefined ? { effectiveUrl: options.url } : {}),
        discovery: createEmptyDiscovery(options.targetDir),
        results: [
          {
            id: checkId,
            passed: false,
            severity: 'critical',
            summary: 'Mock failure for external URL dossier test',
            evidence: 'GET /admin returned 200',
            affectedTarget: '/admin',
            fixHint: 'Require admin session.',
            durationMs: 1,
          },
        ],
        launchGatePassed: false,
        cleanupFailed: false,
        durationMs: 1,
      };
    };

    const server = createCrashTestMcpServer({ runAuditImpl: mockRunAudit });
    const client = new Client({ name: 'url-dossier-client', version: '0.1.0' });
    activeClients.push(client);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const cleanUrlRes = await client.callTool({
        name: 'crashtest_audit',
        arguments: {
          targetDir: VICTIM_APP_DIR,
          onlyChecks: ['auth/open-admin-routes'],
          url: 'http://127.0.0.1:3000',
          noBrowser: true,
        },
      });
      expect(cleanUrlRes.isError).not.toBe(true);
      const cleanDossier = extractTextBlocks(cleanUrlRes)[1] ?? '';
      expect(cleanDossier).toContain(
        '--only auth/open-admin-routes --url http://127.0.0.1:3000 --no-browser',
      );
      expect(cleanDossier).not.toContain('--force-build');

      const queryUrlRes = await client.callTool({
        name: 'crashtest_audit',
        arguments: {
          targetDir: VICTIM_APP_DIR,
          onlyChecks: ['auth/open-admin-routes'],
          url: 'http://127.0.0.1:3000/?token=mcp_url_secret_777#frag_888',
          noBrowser: true,
        },
      });
      expect(queryUrlRes.isError).not.toBe(true);
      const queryDossier = extractTextBlocks(queryUrlRes)[1] ?? '';
      expect(queryDossier).toContain(
        "--only auth/open-admin-routes --url 'http://127.0.0.1:3000/?token=[REDACTED]#[REDACTED]' --no-browser",
      );
      expect(queryDossier).not.toContain('mcp_url_secret_777');
      expect(queryDossier).not.toContain('frag_888');
      expect(queryDossier).not.toContain('--force-build');

      const noUrlRes = await client.callTool({
        name: 'crashtest_audit',
        arguments: {
          targetDir: VICTIM_APP_DIR,
          onlyChecks: ['auth/open-admin-routes'],
          noBrowser: true,
        },
      });
      expect(noUrlRes.isError).not.toBe(true);
      const noUrlDossier = extractTextBlocks(noUrlRes)[1] ?? '';
      expect(noUrlDossier).toContain('--only auth/open-admin-routes --force-build --no-browser');
      expect(noUrlDossier).not.toContain('--url');
    } finally {
      await server.close();
    }
  });
});

describe('Step 6 CrashTest CLI MCP stdio end-to-end tests', () => {
  it('communicates over StdioClientTransport on dist/cli.js mcp and exits cleanly', async () => {
    const client = new Client({ name: 'stdio-e2e-client', version: '0.1.0' });
    activeClients.push(client);

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [DIST_CLI_PATH, 'mcp'],
      cwd: ROOT_DIR,
      stderr: 'pipe',
    });

    await client.connect(transport);

    const listed = await client.listTools();
    expect(listed.tools.map((t) => t.name)).toContain('crashtest_verify_check');

    const discoverRes = await client.callTool({
      name: 'crashtest_discover',
      arguments: { targetDir: VICTIM_APP_DIR },
    });
    expect(discoverRes.isError).not.toBe(true);
    const discoverParsed = parseJsonRecord(extractTextBlocks(discoverRes)[0] ?? '{}');
    expect(discoverParsed['isNextJs']).toBe(true);

    const verifyRes = await client.callTool({
      name: 'crashtest_verify_check',
      arguments: {
        targetDir: VICTIM_APP_DIR,
        checkId: 'config/leaked-client-secrets',
        noServer: true,
        noBrowser: true,
      },
    });
    expect(verifyRes.isError).not.toBe(true);
    const verifyText = extractTextBlocks(verifyRes)[0] ?? '';
    expect(verifyText).toContain('NEXT_PUBLIC_STRIPE_SECRET_KEY');
    expect(verifyText).not.toContain('sk_live_FAKE_CRASHTEST_KEY_12345');

    await client.close();
    activeClients.pop();
  }, 30_000);

  it('isolates JSON-RPC protocol stdout from accidental process.stdout.write and console.* leaks', async () => {
    const fakeStdout = new PassThrough();
    const fakeStderr = new PassThrough();
    const realStdoutChunks: string[] = [];
    const realStderrChunks: string[] = [];
    fakeStdout.setEncoding('utf8');
    fakeStderr.setEncoding('utf8');
    fakeStdout.on('data', (chunk: string) => {
      realStdoutChunks.push(chunk);
    });
    fakeStderr.on('data', (chunk: string) => {
      realStderrChunks.push(chunk);
    });

    const guard = installStdioStdoutGuard(fakeStdout, fakeStderr);
    try {
      // Accidental direct write to stdout must be diverted to stderr.
      fakeStdout.write('DIRECT_STDOUT_LEAK\n');
      // Protocol transport write must still reach real stdout cleanly.
      await new Promise<void>((resolveWrite, rejectWrite) => {
        guard.protocolStdout.write('{"jsonrpc":"2.0","id":1}\n', (err) => {
          if (err !== null && err !== undefined) {
            rejectWrite(err);
          } else {
            resolveWrite();
          }
        });
      });

      // All stdout-writing console methods must divert to targetStderr.
      console.log('CONSOLE_LOG_LEAK');
      console.info('CONSOLE_INFO_LEAK');
      console.debug('CONSOLE_DEBUG_LEAK');
      console.warn('CONSOLE_WARN_LEAK');
      console.dir({ dirLeak: true });
      console.table(['TABLE_LEAK']);
      console.trace('TRACE_LEAK');
    } finally {
      guard.restore();
    }

    const allStdout = realStdoutChunks.join('');
    const allStderr = realStderrChunks.join('');
    expect(allStdout).toBe('{"jsonrpc":"2.0","id":1}\n');
    expect(allStderr).toContain('DIRECT_STDOUT_LEAK');
    expect(allStderr).toContain('CONSOLE_LOG_LEAK');
    expect(allStderr).toContain('CONSOLE_INFO_LEAK');
    expect(allStderr).toContain('CONSOLE_DEBUG_LEAK');
    expect(allStderr).toContain('CONSOLE_WARN_LEAK');
    expect(allStderr).toContain('dirLeak');
    expect(allStderr).toContain('TABLE_LEAK');
    expect(allStderr).toContain('TRACE_LEAK');
  });

  it('emits zero non-JSON-RPC bytes on stdout during raw stdio session', async () => {
    const outcome = await new Promise<{
      readonly exitCode: number | null;
      readonly stdout: string;
      readonly stderr: string;
    }>((resolveRun, rejectRun) => {
      const child = spawn(process.execPath, [DIST_CLI_PATH, 'mcp'], {
        cwd: ROOT_DIR,
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      let stdout = '';
      let stderr = '';
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        stdout += chunk;
      });
      child.stderr.on('data', (chunk: string) => {
        stderr += chunk;
      });
      child.once('error', rejectRun);
      child.once('close', (code) => {
        resolveRun({ exitCode: code, stdout, stderr });
      });

      const initFrame = JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'raw-stdio-probe', version: '0.1.0' },
        },
      });
      child.stdin.write(`${initFrame}\n`);
      child.stdin.end();
    });

    expect(outcome.exitCode).toBe(0);
    const lines = outcome.stdout
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    expect(lines.length).toBeGreaterThanOrEqual(1);
    for (const line of lines) {
      const parsed = parseJsonRecord(line);
      expect(parsed['jsonrpc']).toBe('2.0');
      expect(parsed['id']).toBe(1);
    }
    expect(outcome.stderr).not.toContain('sk_live_FAKE_CRASHTEST_KEY_12345');
  }, 20_000);

  it('cleans up detached child Next.js processes without orphaning when MCP stdio client disconnects mid-audit', async () => {
    const fakeNextDir = await createTempDir();
    const pidFile = join(fakeNextDir, 'spawned-next.pid');
    await writeFixtureFiles(fakeNextDir, {
      'package.json': JSON.stringify({
        name: 'mcp-disconnect-fixture',
        dependencies: { next: '16.0.0' },
      }),
      'src/app/page.tsx': 'export default function Page() { return null; }\n',
      '.next/BUILD_ID': 'fake-build-id\n',
      'node_modules/next/package.json': JSON.stringify({
        name: 'next',
        bin: { next: 'dist/bin/next' },
      }),
      'node_modules/next/dist/bin/next': [
        '#!/usr/bin/env node',
        "const fs = require('node:fs');",
        `fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid), 'utf8');`,
        'setInterval(() => {}, 1000);',
      ].join('\n'),
    });
    await chmod(join(fakeNextDir, 'node_modules/next/dist/bin/next'), 0o755);

    const client = new Client({ name: 'disconnect-stdio-client', version: '0.1.0' });
    activeClients.push(client);
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [DIST_CLI_PATH, 'mcp'],
      cwd: ROOT_DIR,
      stderr: 'pipe',
    });

    await client.connect(transport);

    // Kick off an audit that starts our synthetic Next.js server, then wait for its PID file.
    const auditCall = client
      .callTool({
        name: 'crashtest_verify_check',
        arguments: {
          targetDir: fakeNextDir,
          checkId: 'config/workspace-sanity',
          noServer: false,
          noBrowser: true,
        },
      })
      .catch(() => undefined);

    let spawnedPid: number | undefined;
    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline) {
      try {
        const rawPid = (await readFile(pidFile, 'utf8')).trim();
        const parsedPid = Number.parseInt(rawPid, 10);
        if (Number.isInteger(parsedPid) && parsedPid > 0) {
          spawnedPid = parsedPid;
          break;
        }
      } catch {
        // Wait until the synthetic Next.js process writes its PID file.
      }
      await new Promise((r) => setTimeout(r, 50));
    }

    expect(spawnedPid).toBeDefined();
    if (spawnedPid !== undefined) {
      expect(isPidAlive(spawnedPid)).toBe(true);
    }

    // Disconnect client mid-audit!
    await client.close();
    activeClients.pop();
    await auditCall;

    // Wait briefly for OS process reaping and verify the detached child is dead (not orphaned).
    if (spawnedPid !== undefined) {
      const reapDeadline = Date.now() + 3_000;
      while (Date.now() < reapDeadline && isPidAlive(spawnedPid)) {
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(isPidAlive(spawnedPid)).toBe(false);
    }
  }, 25_000);

  it('supports crashtest list and crashtest run --only --json --dossier over CLI subprocess and keeps --json stdout pure on fatal errors', async () => {
    const listOutcome = await execFileAsync(process.execPath, [DIST_CLI_PATH, 'list'], {
      cwd: ROOT_DIR,
    });
    expect(listOutcome.stdout).toContain(`Registered CrashTest Checks (${String(DEFAULT_CHECK_PLUGINS.length)}):`);
    expect(listOutcome.stdout).toContain('config/leaked-client-secrets');

    const tmpDir = await createTempDir();
    const dossierPath = join(tmpDir, 'CLI_DOSSIER.md');

    const runOutcome = await runCliSubprocess([
      'run',
      VICTIM_APP_DIR,
      '--only',
      'config/leaked-client-secrets',
      '--no-server',
      '--json',
      '--dossier',
      dossierPath,
    ]);

    expect(runOutcome.exitCode).toBe(1);
    const parsedJson = parseJsonRecord(runOutcome.stdout);
    expect(parsedJson['launchGate']).toBe('FAIL');
    const results = parsedJson['results'];
    expect(Array.isArray(results)).toBe(true);
    if (Array.isArray(results) && isPlainRecord(results[0])) {
      expect(results).toHaveLength(1);
      expect(results[0]['id']).toBe('config/leaked-client-secrets');
      expect(results[0]['passed']).toBe(false);
    }
    expect(runOutcome.stdout).not.toContain('sk_live_FAKE_CRASHTEST_KEY_12345');
    expect(runOutcome.stderr).not.toContain('sk_live_FAKE_CRASHTEST_KEY_12345');

    const dossierContent = await readFile(dossierPath, 'utf8');
    expect(dossierContent).toContain('# CrashTest Fix Dossier');
    expect(dossierContent).toContain('--only config/leaked-client-secrets');
    expect(dossierContent).not.toContain('sk_live_FAKE_CRASHTEST_KEY_12345');

    // Fatal errors under --json must emit ZERO bytes on stdout and redact secrets on stderr.
    const fatalMissingDir = await runCliSubprocess([
      'run',
      join(tmpDir, 'missing-project'),
      '--no-server',
      '--json',
    ]);
    expect(fatalMissingDir.exitCode).toBe(1);
    expect(fatalMissingDir.stdout).toBe('');
    expect(fatalMissingDir.stderr).toContain('does not exist');

    const fatalDirDossier = await runCliSubprocess([
      'run',
      VICTIM_APP_DIR,
      '--no-server',
      '--json',
      '--dossier',
      tmpDir,
    ]);
    expect(fatalDirDossier.exitCode).toBe(1);
    expect(fatalDirDossier.stdout).toBe('');
    expect(fatalDirDossier.stderr).toContain('is a directory');

    const fatalUnknownCheck = await runCliSubprocess([
      'run',
      VICTIM_APP_DIR,
      '--no-server',
      '--json',
      '--only',
      'unknown/check-id',
    ]);
    expect(fatalUnknownCheck.exitCode).toBe(1);
    expect(fatalUnknownCheck.stdout).toBe('');
    expect(fatalUnknownCheck.stderr).toContain('Unknown check ID(s)');

    const fatalCredUrl = await runCliSubprocess([
      'run',
      VICTIM_APP_DIR,
      '--no-server',
      '--json',
      '--url',
      'http://alice:cli_fatal_secret_pw_999@127.0.0.1:3000/?token=cli_fatal_qp_888',
    ]);
    expect(fatalCredUrl.exitCode).toBe(1);
    expect(fatalCredUrl.stdout).toBe('');
    expect(fatalCredUrl.stderr).not.toContain('cli_fatal_secret_pw_999');
    expect(fatalCredUrl.stderr).not.toContain('cli_fatal_qp_888');
  }, 25_000);

  it('prints the CLI version and exits 0 for both dist/cli.js --version and extensionless dist/cli --version', async () => {
    const pkg = parseJsonRecord(await readFile(resolve(ROOT_DIR, 'package.json'), 'utf8'));
    expect(typeof pkg['version']).toBe('string');
    const expectedVersion = String(pkg['version']);

    const withExtension = await runCliSubprocess(['--version'], join('dist', 'cli.js'));
    expect(withExtension.exitCode).toBe(0);
    expect(withExtension.stdout.trim()).toBe(expectedVersion);
    expect(withExtension.stderr).toBe('');

    const extensionless = await runCliSubprocess(['--version'], join('dist', 'cli'));
    expect(extensionless.exitCode).toBe(0);
    expect(extensionless.stdout.trim()).toBe(expectedVersion);
    expect(extensionless.stderr).toBe('');
  });
});
