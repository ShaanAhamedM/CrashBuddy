import { describe, expect, it } from 'vitest';
import {
  classifyPagesFile,
  isAppRouteFile,
  normalizeAppRouterSegments,
} from '../src/discovery/route-parser.js';

describe('normalizeAppRouterSegments', () => {
  it('skips intercepting routes instead of emitting fake URLs', () => {
    expect(normalizeAppRouterSegments('@modal/(.)photo/[id]/page.tsx')).toBeUndefined();
    expect(normalizeAppRouterSegments('feed/(..)photo/[id]/page.tsx')).toBeUndefined();
    expect(normalizeAppRouterSegments('a/b/(..)(..)photo/page.tsx')).toBeUndefined();
    expect(normalizeAppRouterSegments('(...)login/page.tsx')).toBeUndefined();
  });

  it('removes nested route groups and slots and handles root index routes', () => {
    expect(normalizeAppRouterSegments('page.tsx')).toBe('/');
    expect(normalizeAppRouterSegments('@modal/page.tsx')).toBe('/');
    expect(normalizeAppRouterSegments('@sidebar/page.tsx')).toBe('/');
    expect(normalizeAppRouterSegments('(marketing)/(home)/page.tsx')).toBe('/');
    expect(normalizeAppRouterSegments('(shop)/@panel/(inner)/cart/page.tsx')).toBe('/cart');
  });

  it('accepts Windows separators', () => {
    expect(normalizeAppRouterSegments('(auth)\\login\\page.tsx')).toBe('/login');
    expect(normalizeAppRouterSegments('_private\\page.tsx')).toBeUndefined();
  });

  it('decodes %5F folders to a literal underscore URL segment', () => {
    expect(normalizeAppRouterSegments('%5Fhealth/page.tsx')).toBe('/_health');
    expect(normalizeAppRouterSegments('%5fhealth/route.ts')).toBe('/_health');
  });
});

describe('isAppRouteFile', () => {
  it('accepts route.tsx and route.jsx (e.g. ImageResponse handlers)', () => {
    expect(isAppRouteFile('route.tsx')).toBe(true);
    expect(isAppRouteFile('route.jsx')).toBe(true);
    expect(isAppRouteFile('route.d.ts')).toBe(false);
  });
});

describe('classifyPagesFile', () => {
  it('accepts Windows separators and ignores .d.mts files', () => {
    expect(classifyPagesFile('api\\users\\[id].ts')).toEqual({
      kind: 'api',
      urlPath: '/api/users/[id]',
    });
    expect(classifyPagesFile('blog\\index.tsx')).toEqual({ kind: 'page', urlPath: '/blog' });
    expect(classifyPagesFile('types.d.mts')).toBeUndefined();
  });
});
