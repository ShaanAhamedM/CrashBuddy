import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  cacheDir: join(tmpdir(), 'crashbuddy-vitest-cache'),
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node',
    // Many tests start real Node, server or Chromium processes; 5 s is too short on a busy laptop.
    testTimeout: 20_000,
    globalSetup: ['./tests/setup-cage-agent.ts'],
    fsModuleCachePath: join(tmpdir(), 'crashbuddy-vitest-fs-cache'),
  },
});
