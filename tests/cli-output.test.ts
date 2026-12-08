import { describe, expect, it } from 'vitest';
import { formatDiscoverySummary } from '../src/core/format-discovery.js';
import { runDiscoverySafely } from '../src/core/run-discovery.js';
import { sanitizeForTerminal } from '../src/core/terminal-text.js';
import { createEmptyDiscovery, type DiscoveredProject } from '../src/types/discovery.js';

describe('sanitizeForTerminal', () => {
  it('escapes ANSI escape sequences and bidi overrides', () => {
    expect(sanitizeForTerminal('16.0.0\u001b[2J\u202E')).toBe('16.0.0\\u{1b}[2J\\u{202e}');
    expect(sanitizeForTerminal('plain text')).toBe('plain text');
    expect(sanitizeForTerminal('col1	col2')).toBe('col1	col2');
  });
});

describe('formatDiscoverySummary', () => {
  it('does not pass terminal control sequences from package.json or file names through', () => {
    const discovery: DiscoveredProject = {
      ...createEmptyDiscovery('/tmp/x'),
      isNextJs: true,
      nextVersion: '16.0.0\u001b]0;pwned\u0007',
      envFiles: [{ filePath: '.env.\u001b[31mred', keys: ['A'] }],
    };
    const output = formatDiscoverySummary(discovery);
    expect(output).not.toContain('\u001b');
    expect(output).not.toContain('\u0007');
  });

  it('lists skipped paths so incomplete scans are visible', () => {
    const discovery: DiscoveredProject = {
      ...createEmptyDiscovery('/tmp/x'),
      issues: [{ path: 'app/secret', operation: 'readdir', code: 'EACCES' }],
    };
    const output = formatDiscoverySummary(discovery);
    expect(output).toContain('Skipped Paths:    1');
    expect(output).toContain('app/secret (readdir: EACCES)');
  });
});

describe('runDiscoverySafely', () => {
  it('returns an empty discovery and a diagnostic when discovery throws', async () => {
    const outcome = await runDiscoverySafely('/tmp/project', () =>
      Promise.reject(new Error('boom', { cause: new Error('EMFILE') })),
    );
    expect(outcome.discovery).toEqual(createEmptyDiscovery('/tmp/project'));
    expect(outcome.failure).toBe('Project discovery failed: Error: boom (cause: EMFILE)');
  });

  it('passes through successful discovery without a failure', async () => {
    const discovery = createEmptyDiscovery('/tmp/project');
    const outcome = await runDiscoverySafely('/tmp/project', () => Promise.resolve(discovery));
    expect(outcome).toEqual({ discovery });
  });
});
