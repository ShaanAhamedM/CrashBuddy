import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  cacheDir: join(tmpdir(), 'crashbuddy-vitest-cache'),
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node',
    globalSetup: ['./tests/setup-cage-agent.ts'],
    fsModuleCachePath: join(tmpdir(), 'crashbuddy-vitest-fs-cache'),
  },
});
