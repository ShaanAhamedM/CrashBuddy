import { resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it } from 'vitest';
import type { AuditRunOptions, AuditRunResult } from '../src/core/audit-runner.js';
import { createCrashBuddyMcpServer } from '../src/mcp/server.js';
import type { CheckResult } from '../src/types/check.js';
import { createEmptyDiscovery } from '../src/types/discovery.js';
import { createTempDir, cleanupTempDirs, writeFixtureFiles } from './helpers/fixtures.js';
import { isPlainRecord, parseJsonRecord } from './helpers/json.js';

const VICTIM_APP_DIR = resolve(import.meta.dirname, '..', 'test-fixtures', 'victim-app');
const SECRET_TOKEN = 'super_secret_token_A_999';

const activeClients: Client[] = [];

afterEach(async () => {
  await Promise.all(activeClients.splice(0).map((client) => client.close()));
  await cleanupTempDirs();
});

function textOf(result: unknown): string {
  if (!isPlainRecord(result) || !Array.isArray(result['content'])) {
    return '';
  }
  const first: unknown = result['content'][0];
  return isPlainRecord(first) && typeof first['text'] === 'string' ? first['text'] : '';
}

function failing(
  id: string,
  severity: CheckResult['severity'],
  extra: Partial<CheckResult> = {},
): CheckResult {
  return {
    id,
    passed: false,
    severity,
    summary: `${id} is broken.`,
    evidence: 'proof line',
    durationMs: 1,
    ...extra,
  };
}

function passing(id: string): CheckResult {
  return { id, passed: true, severity: 'info', summary: 'fine', evidence: '', durationMs: 1 };
}

/** A fake audit whose answers can be changed between calls, like a project being fixed. */
class FakeProject {
  answers = new Map<string, CheckResult>();
  readonly calls: AuditRunOptions[] = [];

  readonly run = async (options: AuditRunOptions): Promise<AuditRunResult> => {
    this.calls.push(options);
    const wanted = options.onlyChecks;
    const results = [...this.answers.values()].filter(
      (result) => wanted === undefined || wanted.includes(result.id),
    );
    return {
      targetPath: options.targetDir,
      discovery: createEmptyDiscovery(options.targetDir),
      results,
      launchGatePassed: results.every((result) => result.passed),
      cleanupFailed: false,
      durationMs: 1,
    };
  };
}

async function connect(project: FakeProject): Promise<Client> {
  const server = createCrashBuddyMcpServer({ runAuditImpl: project.run });
  const client = new Client({ name: 'issues-client', version: '0.1.0' });
  activeClients.push(client);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown>) {
  const result = await client.callTool({ name, arguments: args });
  return { isError: result.isError === true, text: textOf(result) };
}

function shopWithTwoProblems(): FakeProject {
  const project = new FakeProject();
  project.answers = new Map(
    [
      failing('config/hardcoded-secrets', 'high', {
        affectedTarget: 'src/pay.ts',
        locations: [{ file: 'src/pay.ts', line: 3 }],
        fixHint: 'Move it to an environment variable.',
      }),
      failing('chaos/malformed-json-stack-leak', 'medium'),
      passing('config/cors-and-headers'),
    ].map((result) => [result.id, result]),
  );
  return project;
}

describe('crashbuddy_list_issues', () => {
  it('asks for an audit first when none has run', async () => {
    const client = await connect(shopWithTwoProblems());
    const res = await call(client, 'crashbuddy_list_issues', { targetDir: VICTIM_APP_DIR });
    expect(res.isError).toBe(true);
    expect(res.text).toContain('Run crashbuddy_audit');
  });

  it('lists the open issues after an audit, worst first, with score and verdict', async () => {
    const client = await connect(shopWithTwoProblems());
    await call(client, 'crashbuddy_audit', { targetDir: VICTIM_APP_DIR });
    const res = await call(client, 'crashbuddy_list_issues', { targetDir: VICTIM_APP_DIR });
    expect(res.isError).toBe(false);
    const payload = parseJsonRecord(res.text);
    expect(payload['score']).toBe(79);
    expect(payload['verdict']).toBe('RISKY');
    expect(payload['totalIssues']).toBe(2);
    const issues = payload['issues'];
    expect(Array.isArray(issues)).toBe(true);
    const ids = Array.isArray(issues)
      ? issues.map((issue: unknown) => (isPlainRecord(issue) ? issue['id'] : undefined))
      : [];
    expect(ids).toEqual(['config/hardcoded-secrets', 'chaos/malformed-json-stack-leak']);
    // The short list leaves out the long parts.
    expect(res.text).not.toContain('fixPrompt');
    expect(res.text).toContain('src/pay.ts');
  });

  it('filters by severity, area and limit, and reports how many matched', async () => {
    const client = await connect(shopWithTwoProblems());
    await call(client, 'crashbuddy_audit', { targetDir: VICTIM_APP_DIR });

    const high = parseJsonRecord(
      (
        await call(client, 'crashbuddy_list_issues', {
          targetDir: VICTIM_APP_DIR,
          minSeverity: 'high',
        })
      ).text,
    );
    expect(high['matching']).toBe(1);
    expect(high['totalIssues']).toBe(2);

    const reliability = parseJsonRecord(
      (
        await call(client, 'crashbuddy_list_issues', {
          targetDir: VICTIM_APP_DIR,
          area: 'reliability',
        })
      ).text,
    );
    expect(reliability['matching']).toBe(1);

    const limited = parseJsonRecord(
      (await call(client, 'crashbuddy_list_issues', { targetDir: VICTIM_APP_DIR, limit: 1 })).text,
    );
    expect(limited['matching']).toBe(2);
    expect(Array.isArray(limited['issues']) ? limited['issues'].length : -1).toBe(1);
  });

  it('refuses bad filters and unknown arguments', async () => {
    const client = await connect(shopWithTwoProblems());
    await call(client, 'crashbuddy_audit', { targetDir: VICTIM_APP_DIR });
    expect(
      (
        await call(client, 'crashbuddy_list_issues', {
          targetDir: VICTIM_APP_DIR,
          minSeverity: 'huge',
        })
      ).isError,
    ).toBe(true);
    expect(
      (await call(client, 'crashbuddy_list_issues', { targetDir: VICTIM_APP_DIR, area: 'vibes' }))
        .isError,
    ).toBe(true);
    expect(
      (await call(client, 'crashbuddy_list_issues', { targetDir: VICTIM_APP_DIR, limit: 0 }))
        .isError,
    ).toBe(true);
    expect(
      (await call(client, 'crashbuddy_list_issues', { targetDir: VICTIM_APP_DIR, extra: 1 }))
        .isError,
    ).toBe(true);
  });
});

describe('crashbuddy_get_issue', () => {
  it('returns the full issue with files, proof and a ready-to-paste fix prompt', async () => {
    const client = await connect(shopWithTwoProblems());
    await call(client, 'crashbuddy_audit', { targetDir: VICTIM_APP_DIR });
    const res = await call(client, 'crashbuddy_get_issue', {
      targetDir: VICTIM_APP_DIR,
      issueId: 'config/hardcoded-secrets',
    });
    expect(res.isError).toBe(false);
    const issue = parseJsonRecord(res.text);
    expect(issue['id']).toBe('config/hardcoded-secrets');
    expect(issue['locations']).toEqual([{ file: 'src/pay.ts', line: 3 }]);
    const prompt = String(issue['fixPrompt']);
    expect(prompt).toContain('Move it to an environment variable.');
    expect(prompt).toContain('src/pay.ts:3');
    expect(String(issue['verifyCommand'])).toContain('--only config/hardcoded-secrets');
  });

  it('says so when the issue is not open, and points at the list', async () => {
    const client = await connect(shopWithTwoProblems());
    await call(client, 'crashbuddy_audit', { targetDir: VICTIM_APP_DIR });
    const passed = await call(client, 'crashbuddy_get_issue', {
      targetDir: VICTIM_APP_DIR,
      issueId: 'config/cors-and-headers',
    });
    expect(passed.isError).toBe(true);
    expect(passed.text).toContain('crashbuddy_list_issues');
  });

  it('keeps auth secrets out of everything it returns, and re-checks with the same auth file', async () => {
    const tmpDir = await createTempDir();
    await writeFixtureFiles(tmpDir, {
      'auth.json': JSON.stringify({
        userA: { headers: { Authorization: `Bearer ${SECRET_TOKEN}` }, ownedRoutes: ['/api/a'] },
        userB: { headers: { Authorization: 'Bearer another_secret_token_B_888' } },
      }),
    });
    const project = new FakeProject();
    project.answers = new Map([
      [
        'auth/idor-cross-account',
        failing('auth/idor-cross-account', 'critical', {
          summary: `Leaked ${SECRET_TOKEN}`,
          evidence: `Authorization: Bearer ${SECRET_TOKEN}`,
          affectedTarget: `/api/orders/1?token=${SECRET_TOKEN}`,
          fixHint: `Rotate ${SECRET_TOKEN}`,
        }),
      ],
    ]);
    const client = await connect(project);
    await call(client, 'crashbuddy_audit', { targetDir: tmpDir, authConfigPath: 'auth.json' });

    const list = await call(client, 'crashbuddy_list_issues', { targetDir: tmpDir });
    const issue = await call(client, 'crashbuddy_get_issue', {
      targetDir: tmpDir,
      issueId: 'auth/idor-cross-account',
    });
    const verify = await call(client, 'crashbuddy_verify_fix', {
      targetDir: tmpDir,
      issueId: 'auth/idor-cross-account',
    });
    for (const output of [list.text, issue.text, verify.text]) {
      expect(output).not.toContain(SECRET_TOKEN);
      expect(output).not.toContain('another_secret_token_B_888');
    }
    expect(issue.text).toContain('auth/idor-cross-account');
    // The re-check ran with the auth that the audit used.
    const verifyCall = project.calls.at(-1);
    expect(verifyCall?.auth?.userA?.headers['Authorization']).toBe(`Bearer ${SECRET_TOKEN}`);
    expect(issue.text).toContain('--auth-config');
  });
});

describe('crashbuddy_verify_fix', () => {
  it('needs an earlier audit', async () => {
    const client = await connect(shopWithTwoProblems());
    const res = await call(client, 'crashbuddy_verify_fix', {
      targetDir: VICTIM_APP_DIR,
      issueId: 'config/hardcoded-secrets',
    });
    expect(res.isError).toBe(true);
    expect(res.text).toContain('Run crashbuddy_audit');
  });

  it('reports fixed, shows the score going up and points at the next issue', async () => {
    const project = shopWithTwoProblems();
    const client = await connect(project);
    await call(client, 'crashbuddy_audit', { targetDir: VICTIM_APP_DIR });

    // The developer fixes the hard-coded key.
    project.answers.set('config/hardcoded-secrets', passing('config/hardcoded-secrets'));
    const res = await call(client, 'crashbuddy_verify_fix', {
      targetDir: VICTIM_APP_DIR,
      issueId: 'config/hardcoded-secrets',
    });
    expect(res.isError).toBe(false);
    const payload = parseJsonRecord(res.text);
    expect(payload['status']).toBe('fixed');
    expect(payload['scoreBefore']).toBe(79);
    expect(payload['scoreAfter']).toBe(94);
    expect(payload['verdict']).toBe('SHIP READY');
    expect(payload['remainingIssues']).toBe(1);
    expect(payload['issue']).toBeUndefined();
    const next = payload['nextIssue'];
    expect(isPlainRecord(next) ? next['id'] : undefined).toBe('chaos/malformed-json-stack-leak');

    // The fixed issue is gone from the list.
    const listed = parseJsonRecord(
      (await call(client, 'crashbuddy_list_issues', { targetDir: VICTIM_APP_DIR })).text,
    );
    expect(listed['totalIssues']).toBe(1);
    expect(listed['score']).toBe(94);
  });

  it('runs only that check, the same way the audit ran', async () => {
    const project = shopWithTwoProblems();
    const client = await connect(project);
    await call(client, 'crashbuddy_audit', {
      targetDir: VICTIM_APP_DIR,
      noBrowser: true,
      ignoreRoutes: ['/admin'],
    });
    await call(client, 'crashbuddy_verify_fix', {
      targetDir: VICTIM_APP_DIR,
      issueId: 'config/hardcoded-secrets',
    });
    const verifyCall = project.calls.at(-1);
    expect(verifyCall?.onlyChecks).toEqual(['config/hardcoded-secrets']);
    expect(verifyCall?.browser).toBe(false);
    expect(verifyCall?.ignoreRoutes).toEqual(['/admin']);
    expect(verifyCall?.allowRemoteLoad).toBe(false);
  });

  it('says still-failing, with the issue as it stands now', async () => {
    const project = shopWithTwoProblems();
    const client = await connect(project);
    await call(client, 'crashbuddy_audit', { targetDir: VICTIM_APP_DIR });
    project.answers.set(
      'config/hardcoded-secrets',
      failing('config/hardcoded-secrets', 'high', {
        summary: 'A key is still in src/old.ts.',
        locations: [{ file: 'src/old.ts', line: 9 }],
      }),
    );
    const payload = parseJsonRecord(
      (
        await call(client, 'crashbuddy_verify_fix', {
          targetDir: VICTIM_APP_DIR,
          issueId: 'config/hardcoded-secrets',
        })
      ).text,
    );
    expect(payload['status']).toBe('still-failing');
    expect(payload['scoreAfter']).toBe(79);
    const issue = payload['issue'];
    expect(isPlainRecord(issue) ? issue['title'] : undefined).toBe('A key is still in src/old.ts.');
    expect(isPlainRecord(issue) ? issue['locations'] : undefined).toEqual([
      { file: 'src/old.ts', line: 9 },
    ]);
  });

  it('does not call a skipped check fixed, and keeps the earlier answer', async () => {
    const project = shopWithTwoProblems();
    const client = await connect(project);
    await call(client, 'crashbuddy_audit', { targetDir: VICTIM_APP_DIR });
    project.answers.set('chaos/malformed-json-stack-leak', {
      id: 'chaos/malformed-json-stack-leak',
      passed: true,
      skipped: true,
      severity: 'info',
      summary: 'Skipped: no server could be started.',
      evidence: '',
      durationMs: 1,
    });
    const payload = parseJsonRecord(
      (
        await call(client, 'crashbuddy_verify_fix', {
          targetDir: VICTIM_APP_DIR,
          issueId: 'chaos/malformed-json-stack-leak',
        })
      ).text,
    );
    expect(payload['status']).toBe('not-run');
    expect(String(payload['message'])).toContain('no server could be started');
    expect(payload['scoreAfter']).toBe(79);
    expect(payload['remainingIssues']).toBe(2);
  });

  it('refuses an issue that is not open', async () => {
    const client = await connect(shopWithTwoProblems());
    await call(client, 'crashbuddy_audit', { targetDir: VICTIM_APP_DIR });
    const res = await call(client, 'crashbuddy_verify_fix', {
      targetDir: VICTIM_APP_DIR,
      issueId: 'config/cors-and-headers',
    });
    expect(res.isError).toBe(true);
    expect(res.text).toContain('no open issue');
  });
});

describe('the issue store across audits', () => {
  it('replaces everything after a full audit, but only updates the named checks after a partial one', async () => {
    const project = shopWithTwoProblems();
    const client = await connect(project);
    await call(client, 'crashbuddy_audit', { targetDir: VICTIM_APP_DIR });

    // A partial audit of one check that now passes leaves the other issue in place.
    project.answers.set('config/hardcoded-secrets', passing('config/hardcoded-secrets'));
    await call(client, 'crashbuddy_audit', {
      targetDir: VICTIM_APP_DIR,
      onlyChecks: ['config/hardcoded-secrets'],
    });
    let listed = parseJsonRecord(
      (await call(client, 'crashbuddy_list_issues', { targetDir: VICTIM_APP_DIR })).text,
    );
    expect(listed['totalIssues']).toBe(1);

    // A full audit starts over from what it found.
    project.answers = new Map([['config/cors-and-headers', passing('config/cors-and-headers')]]);
    await call(client, 'crashbuddy_audit', { targetDir: VICTIM_APP_DIR });
    listed = parseJsonRecord(
      (await call(client, 'crashbuddy_list_issues', { targetDir: VICTIM_APP_DIR })).text,
    );
    expect(listed['totalIssues']).toBe(0);
    expect(listed['score']).toBe(100);
  });
});

describe('crashbuddy_discover on other stacks', () => {
  it('reports the detected stack for a project that is not Next.js, without a file list', async () => {
    const tmpDir = await createTempDir();
    await writeFixtureFiles(tmpDir, {
      'package.json': JSON.stringify({ name: 'api', dependencies: { express: '^4.19.0' } }),
      'server.js': "const express = require('express');\n",
    });
    const client = await connect(new FakeProject());
    const res = await call(client, 'crashbuddy_discover', { targetDir: tmpDir });
    expect(res.isError).toBe(false);
    const discovery = parseJsonRecord(res.text);
    expect(discovery['isNextJs']).toBe(false);
    const stacks = discovery['stacks'];
    const ids = Array.isArray(stacks)
      ? stacks.map((stack: unknown) => (isPlainRecord(stack) ? stack['id'] : undefined))
      : [];
    expect(ids).toContain('express');
    expect(discovery['projectFiles']).toEqual([]);
  });
});

describe('custom rules from crashbuddy.rules.json', () => {
  const CUSTOM_ID = 'quality/custom-no-console-log';

  async function projectWithCustomRule(): Promise<string> {
    const dir = await createTempDir();
    await writeFixtureFiles(dir, {
      'crashbuddy.rules.json': JSON.stringify({
        rules: [
          {
            id: 'no-console-log',
            title: 'console.log left in code',
            severity: 'low',
            files: ['.js'],
            pattern: '\\bconsole\\.log\\(',
            message: 'console.log should not ship',
            fix: 'Remove it.',
          },
        ],
      }),
      'app.js': "console.log('hi');\n",
    });
    return dir;
  }

  it('verify_fix accepts an issue that came from a project rule', async () => {
    const dir = await projectWithCustomRule();
    const project = new FakeProject();
    project.answers.set(CUSTOM_ID, failing(CUSTOM_ID, 'low'));
    const client = await connect(project);
    await call(client, 'crashbuddy_audit', { targetDir: dir });

    project.answers.set(CUSTOM_ID, passing(CUSTOM_ID));
    const res = await call(client, 'crashbuddy_verify_fix', { targetDir: dir, issueId: CUSTOM_ID });
    expect(res.isError).toBe(false);
    expect(parseJsonRecord(res.text)['status']).toBe('fixed');
    expect(project.calls.at(-1)?.onlyChecks).toEqual([CUSTOM_ID]);
  });

  it('verify_check and audit onlyChecks accept project rule ids', async () => {
    const dir = await projectWithCustomRule();
    const project = new FakeProject();
    project.answers.set(CUSTOM_ID, failing(CUSTOM_ID, 'low'));
    const client = await connect(project);

    const audit = await call(client, 'crashbuddy_audit', {
      targetDir: dir,
      onlyChecks: [CUSTOM_ID],
    });
    expect(audit.isError).toBe(false);
    const verify = await call(client, 'crashbuddy_verify_check', {
      targetDir: dir,
      checkId: CUSTOM_ID,
    });
    expect(verify.isError).toBe(false);
    expect(project.calls.map((options) => options.onlyChecks)).toEqual([[CUSTOM_ID], [CUSTOM_ID]]);
  });

  it('still rejects a custom id the project does not define', async () => {
    const dir = await projectWithCustomRule();
    const client = await connect(new FakeProject());
    const res = await call(client, 'crashbuddy_verify_check', {
      targetDir: dir,
      checkId: 'quality/custom-not-a-rule',
    });
    expect(res.isError).toBe(true);
    expect(res.text).toContain('Unknown check ID(s)');
  });
});
