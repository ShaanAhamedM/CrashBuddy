import { describe, expect, it } from 'vitest';
import { localImportBindings, resolveLocalModule } from '../src/discovery/local-imports.js';

const FILES = new Set([
  'src/lib/ai.ts',
  'src/routes/index.js',
  'server/routes/users.js',
  'app/__init__.py',
  'app/routers/items.py',
  'app/routers/__init__.py',
  'app/deps.py',
]);

describe('resolveLocalModule', () => {
  it('resolves relative paths, index files and the @/ alias', () => {
    expect(resolveLocalModule('server/index.js', './routes/users', FILES)).toBe(
      'server/routes/users.js',
    );
    expect(resolveLocalModule('src/app.js', './routes', FILES)).toBe('src/routes/index.js');
    expect(resolveLocalModule('src/app/api/chat/route.ts', '@/lib/ai', FILES)).toBe(
      'src/lib/ai.ts',
    );
  });

  it('leaves packages, missing files and paths above the project alone', () => {
    expect(resolveLocalModule('src/app.js', 'express', FILES)).toBeUndefined();
    expect(resolveLocalModule('src/app.js', './nope', FILES)).toBeUndefined();
    expect(resolveLocalModule('app.js', '../../etc/passwd', FILES)).toBeUndefined();
  });

  it('resolves Python modules, packages and relative imports', () => {
    expect(resolveLocalModule('main.py', 'app.routers.items', FILES)).toBe('app/routers/items.py');
    expect(resolveLocalModule('main.py', 'app.routers', FILES)).toBe('app/routers/__init__.py');
    expect(resolveLocalModule('app/routers/items.py', '..deps', FILES)).toBe('app/deps.py');
    expect(resolveLocalModule('app/routers/items.py', '.', FILES)).toBe('app/routers/__init__.py');
  });
});

describe('localImportBindings', () => {
  it('maps JavaScript import and require names to project files', () => {
    const code = [
      "import express from 'express';",
      "import ai, { helper as h } from '@/lib/ai';",
      "const users = require('../server/routes/users');",
      "const { list: listRoutes } = require('./routes');",
    ].join('\n');
    expect(Object.fromEntries(localImportBindings('src/app.js', code, FILES))).toEqual({
      ai: 'src/lib/ai.ts',
      h: 'src/lib/ai.ts',
      users: 'server/routes/users.js',
      listRoutes: 'src/routes/index.js',
    });
  });

  it('maps Python from-imports to the module, or to the package that holds the name', () => {
    const code = [
      'from fastapi import FastAPI',
      'from app.routers import items',
      'from app.deps import get_db as db',
      'import app.routers.items as items_mod',
    ].join('\n');
    expect(Object.fromEntries(localImportBindings('main.py', code, FILES))).toEqual({
      items: 'app/routers/items.py',
      db: 'app/deps.py',
      items_mod: 'app/routers/items.py',
    });
  });
});
