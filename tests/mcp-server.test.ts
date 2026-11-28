import { execFile, spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_CHECK_PLUGINS } from '../src/checks/index.js';
import { createCrashTestMcpServer } from '../src/mcp/server.js';
import { cleanupTempDirs, createTempDir } from './helpers/fixtures.js';

const execFileAsync = promisify(execFile);
const ROOT_DIR = resolve(import.meta.dirname, '..');
const VICTIM_APP_DIR = resolve(ROOT_DIR, 'test-fixtures', 'victim-app');
const DIST_CLI_PATH = resolve(ROOT_DIR, 'dist', 'cli.js');
const TSUP_CLI_PATH = resolve(ROOT_DIR, 'node_modules', 'tsup', 'dist', 'cli-default.js');

function extractTextBlocks(result: unknown): readonly string[] {
  if (typeof result !== 'object' || result === null || !('content' in result)) {
    return [];
  }
  const content = (result as { readonly content: unknown }).content;
  if (!Array.isArray(content)) {
    return [];
  }
  const texts: string[] = [];
  for (const block of content) {
    if (
      typeof block === 'object' &&
      block !== null &&
      'type' in block &&
      (block as { readonly type: unknown }).type === 'text' &&
      'text' in block &&
      typeof (block as { readonly text: unknown }).text === 'string'
    ) {
      texts.push((block as { readonly text: string }).text);
    }
  }
  return texts;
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
      const checksJson = JSON.parse(extractTextBlocks(checksRes)[0] ?? '{}') as {
        readonly checks: readonly { readonly id: string }[];
      };
      expect(checksJson.checks).toHaveLength(DEFAULT_CHECK_PLUGINS.length);

      const discoverRes = await client.callTool({
        name: 'crashtest_discover',
        arguments: { targetDir: VICTIM_APP_DIR },
      });
      expect(discoverRes.isError).not.toBe(true);
      const discoverText = extractTextBlocks(discoverRes)[0] ?? '';
      const discovery = JSON.parse(discoverText) as {
        readonly isNextJs: boolean;
        readonly proxyFile?: string;
        readonly envFiles: readonly { readonly keys: readonly string[] }[];
      };
      expect(discovery.isNextJs).toBe(true);
      expect(discovery.proxyFile).toBe('src/proxy.ts');
      expect(discovery.envFiles[0]?.keys).toContain('NEXT_PUBLIC_STRIPE_SECRET_KEY');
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

      const verifyJson = JSON.parse(verifyBlocks[0] ?? '{}') as {
        readonly checkId: string;
        readonly launchGate: string;
        readonly result: { readonly id: string; readonly passed: boolean; readonly evidence: string };
      };
      expect(verifyJson.checkId).toBe('config/leaked-client-secrets');
      expect(verifyJson.launchGate).toBe('FAIL');
      expect(verifyJson.result.passed).toBe(false);
      expect(verifyJson.result.evidence).toContain('NEXT_PUBLIC_STRIPE_SECRET_KEY');
      expect(verifyBlocks[0]).not.toContain('sk_live_FAKE_CRASHTEST_KEY_12345');
      expect(verifyBlocks[1]).toContain('# CrashTest Fix Dossier');
      expect(verifyBlocks[1]).toContain('--only config/leaked-client-secrets');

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
      const remoteJson = JSON.parse(extractTextBlocks(auditRemoteRes)[0] ?? '{}') as {
        readonly scorecard: { readonly skipped: number };
        readonly results: readonly { readonly skipped?: boolean; readonly summary: string }[];
      };
      expect(remoteJson.scorecard.skipped).toBe(1);
      expect(remoteJson.results[0]?.skipped).toBe(true);
      expect(remoteJson.results[0]?.summary).toContain('remote host');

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
    const discoverParsed = JSON.parse(extractTextBlocks(discoverRes)[0] ?? '{}') as {
      readonly isNextJs: boolean;
    };
    expect(discoverParsed.isNextJs).toBe(true);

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
      const parsed = JSON.parse(line) as { readonly jsonrpc?: string; readonly id?: number };
      expect(parsed.jsonrpc).toBe('2.0');
      expect(parsed.id).toBe(1);
    }
    expect(outcome.stderr).not.toContain('sk_live_FAKE_CRASHTEST_KEY_12345');
  }, 20_000);

  it('supports crashtest list and crashtest run --only --json --dossier over CLI subprocess', async () => {
    const listOutcome = await execFileAsync(process.execPath, [DIST_CLI_PATH, 'list'], {
      cwd: ROOT_DIR,
    });
    expect(listOutcome.stdout).toContain(`Registered CrashTest Checks (${String(DEFAULT_CHECK_PLUGINS.length)}):`);
    expect(listOutcome.stdout).toContain('config/leaked-client-secrets');

    const tmpDir = await createTempDir();
    const dossierPath = join(tmpDir, 'CLI_DOSSIER.md');

    const runOutcome = await new Promise<{
      readonly exitCode: number | null;
      readonly stdout: string;
      readonly stderr: string;
    }>((resolveRun, rejectRun) => {
      const child = spawn(
        process.execPath,
        [
          DIST_CLI_PATH,
          'run',
          VICTIM_APP_DIR,
          '--only',
          'config/leaked-client-secrets',
          '--no-server',
          '--json',
          '--dossier',
          dossierPath,
        ],
        {
          cwd: ROOT_DIR,
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );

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

    expect(runOutcome.exitCode).toBe(1);
    const parsedJson = JSON.parse(runOutcome.stdout) as {
      readonly launchGate: string;
      readonly results: readonly { readonly id: string; readonly passed: boolean }[];
    };
    expect(parsedJson.launchGate).toBe('FAIL');
    expect(parsedJson.results).toHaveLength(1);
    expect(parsedJson.results[0]?.id).toBe('config/leaked-client-secrets');
    expect(parsedJson.results[0]?.passed).toBe(false);
    expect(runOutcome.stdout).not.toContain('sk_live_FAKE_CRASHTEST_KEY_12345');
    expect(runOutcome.stderr).not.toContain('sk_live_FAKE_CRASHTEST_KEY_12345');

    const dossierContent = await readFile(dossierPath, 'utf8');
    expect(dossierContent).toContain('# CrashTest Fix Dossier');
    expect(dossierContent).toContain('--only config/leaked-client-secrets');
    expect(dossierContent).not.toContain('sk_live_FAKE_CRASHTEST_KEY_12345');
  }, 20_000);
});
