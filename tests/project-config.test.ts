import { afterEach, describe, expect, it } from 'vitest';
import {
  loadProjectConfig,
  parseProjectConfig,
  PROJECT_CONFIG_FILE_NAME,
  splitStartCommand,
} from '../src/core/project-config.js';
import { cleanupTempDirs, createTempDir, writeFixtureFiles } from './helpers/fixtures.js';

afterEach(async () => {
  await cleanupTempDirs();
});

describe('parseProjectConfig', () => {
  it('accepts a full valid config', () => {
    const { config, warnings } = parseProjectConfig({
      start: 'npm run dev -- --port {port}',
      port: 3000,
      readyPath: '/health',
      startTimeoutSeconds: 90,
      env: { DEBUG: '0' },
    });
    expect(config).toEqual({
      start: 'npm run dev -- --port {port}',
      port: 3000,
      readyPath: '/health',
      startTimeoutSeconds: 90,
      env: { DEBUG: '0' },
    });
    expect(warnings).toEqual([]);
  });

  it('warns about unknown settings without echoing values', () => {
    const { warnings } = parseProjectConfig({ strat: 'secret-value-here' });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('strat');
    expect(warnings[0]).not.toContain('secret-value-here');
  });

  it.each([
    [[], 'one JSON object'],
    [{ start: '' }, '"start"'],
    [{ start: 'a\nb' }, 'single line'],
    [{ port: 0 }, '"port"'],
    [{ port: '80' }, '"port"'],
    [{ readyPath: 'health' }, '"readyPath"'],
    [{ readyPath: '//evil.example' }, '"readyPath"'],
    [{ readyPath: '/a b' }, '"readyPath"'],
    [{ startTimeoutSeconds: 1 }, '"startTimeoutSeconds"'],
    [{ startTimeoutSeconds: 9999 }, '"startTimeoutSeconds"'],
    [{ env: [] }, '"env"'],
    [{ env: { 'bad-name': 'x' } }, 'letters, digits'],
    [{ env: { OK: 5 } }, 'must be text'],
  ])('rejects %j', (input, expected) => {
    expect(() => parseProjectConfig(input)).toThrow(expected);
  });
});

describe('loadProjectConfig', () => {
  it('returns an empty config when there is no file', async () => {
    const dir = await createTempDir();
    expect(await loadProjectConfig(dir)).toEqual({ config: {}, warnings: [], found: false });
  });

  it('reads the file, and explains broken JSON without printing its contents', async () => {
    const good = await createTempDir();
    await writeFixtureFiles(good, { [PROJECT_CONFIG_FILE_NAME]: '{"start":"npm start"}' });
    expect((await loadProjectConfig(good)).config).toEqual({ start: 'npm start' });

    const bad = await createTempDir();
    await writeFixtureFiles(bad, { [PROJECT_CONFIG_FILE_NAME]: '{"env":{"TOKEN":"sup3rsecret"' });
    const error = await loadProjectConfig(bad).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain('not valid JSON');
    expect((error as Error).message).not.toContain('sup3rsecret');
  });
});

describe('splitStartCommand', () => {
  it('splits words and keeps quoted parts together', () => {
    expect(splitStartCommand('npm run dev -- --port 3000')).toEqual([
      'npm',
      'run',
      'dev',
      '--',
      '--port',
      '3000',
    ]);
    expect(splitStartCommand(`python "my app/run.py" --name 'two words'`)).toEqual([
      'python',
      'my app/run.py',
      '--name',
      'two words',
    ]);
    expect(splitStartCommand('node -e ""')).toEqual(['node', '-e', '']);
  });

  it.each([
    ['npm run build && npm start', 'shell feature'],
    ['npm start | tee log', 'shell feature'],
    ['npm start > out.txt', 'shell feature'],
    ['npm start &', 'shell feature'],
    ['PORT=3000 npm start', '"env" setting'],
    ['node server.js --port $PORT', '$variable'],
    ['node "unclosed', 'never closed'],
    ['   ', 'empty'],
  ])('refuses %j', (command, expected) => {
    expect(() => splitStartCommand(command)).toThrow(expected);
  });
});
