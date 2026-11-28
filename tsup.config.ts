import { defineConfig } from 'tsup';

export default defineConfig([
  {
    entry: ['src/cli.ts'],
    format: ['esm'],
    target: 'node20',
    outDir: 'dist',
    clean: ['cli.js', 'cli.js.map'],
    sourcemap: true,
    splitting: false,
    dts: false,
    banner: {
      js: '#!/usr/bin/env node',
    },
  },
  {
    entry: {
      'cage-agent': 'src/harness/cage-agent.ts',
    },
    format: ['esm'],
    target: 'node20',
    outDir: 'dist',
    clean: ['cage-agent.mjs', 'cage-agent.mjs.map'],
    sourcemap: true,
    splitting: false,
    dts: false,
    outExtension: () => ({ js: '.mjs' }),
  },
]);
