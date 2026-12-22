import { afterEach, describe, expect, it } from 'vitest';
import {
  findNoindex,
  findSiteWideBlock,
  findSiteWideBlockInCode,
  hiddenFromSearchEnginesCheck,
} from '../src/checks/project/hidden-from-search.js';
import { getScoreAreaForCheckId } from '../src/core/score-summary.js';
import { discoverProject } from '../src/discovery/project.js';
import type { CheckContext } from '../src/types/check.js';
import { cleanupTempDirs, createTempDir, writeFixtureFiles } from './helpers/fixtures.js';

afterEach(async () => {
  await cleanupTempDirs();
});

async function contextFor(files: Record<string, string>): Promise<CheckContext> {
  const root = await createTempDir();
  await writeFixtureFiles(root, files);
  return { targetPath: root, discoveredRoutes: [], discovery: await discoverProject(root) };
}

describe('findSiteWideBlock (robots.txt)', () => {
  it('finds "Disallow: /" for every crawler', () => {
    expect(findSiteWideBlock('User-agent: *\nDisallow: /\n')).toBe(2);
    expect(findSiteWideBlock('# staging\nuser-agent: *\n\ndisallow: /*   # all\n')).toBe(4);
  });

  it('ignores blocks for one named bot, open sites and narrow blocks', () => {
    expect(findSiteWideBlock('User-agent: *\nAllow: /\n\nUser-agent: GPTBot\nDisallow: /\n')).toBe(
      undefined,
    );
    expect(findSiteWideBlock('User-agent: *\nDisallow: /admin\nDisallow: /api/\n')).toBe(undefined);
    expect(findSiteWideBlock('User-agent: *\nDisallow:\n')).toBe(undefined);
    expect(findSiteWideBlock('User-agent: *\nDisallow: /\nAllow: /\n')).toBe(undefined);
  });

  it('keeps several user-agent lines in one group', () => {
    expect(findSiteWideBlock('User-agent: Bingbot\nUser-agent: *\nDisallow: /\n')).toBe(3);
    expect(
      findSiteWideBlock('User-agent: CCBot\nDisallow: /\nUser-agent: *\nDisallow: /tmp\n'),
    ).toBe(undefined);
  });
});

describe('findSiteWideBlockInCode (Next.js robots.ts)', () => {
  it('finds a single rule that blocks everyone', () => {
    const code = [
      'export default function robots() {',
      "  return { rules: { userAgent: '*', disallow: '/' } };",
      '}',
    ].join('\n');
    expect(findSiteWideBlockInCode(code)).toBe(2);
  });

  it('stays quiet when the site is open or there are several rules', () => {
    expect(
      findSiteWideBlockInCode("rules: { userAgent: '*', allow: '/', disallow: '/admin' }"),
    ).toBe(undefined);
    expect(
      findSiteWideBlockInCode(
        "rules: [{ userAgent: 'GPTBot', disallow: '/' }, { userAgent: '*', allow: '/' }]",
      ),
    ).toBe(undefined);
  });
});

describe('findNoindex', () => {
  it('finds a noindex meta tag in either attribute order', () => {
    expect(findNoindex('<head>\n<meta name="robots" content="noindex, nofollow">\n</head>')).toBe(
      2,
    );
    expect(findNoindex("<meta content='noindex' name='googlebot' />")).toBe(1);
  });

  it('finds Next.js metadata that turns indexing off', () => {
    const layout = [
      'export const metadata = {',
      "  title: 'Acme',",
      '  robots: {',
      '    index: false,',
      '  },',
      '};',
    ].join('\n');
    expect(findNoindex(layout)).toBe(3);
    expect(findNoindex("export const metadata = { robots: 'noindex' };")).toBe(1);
  });

  it('ignores pages that allow indexing', () => {
    expect(findNoindex('<meta name="robots" content="index, follow">')).toBe(undefined);
    expect(findNoindex('<meta name="description" content="noindex is a word here">')).toBe(
      undefined,
    );
    expect(findNoindex('export const metadata = { robots: { index: true, follow: true } };')).toBe(
      undefined,
    );
  });
});

describe('hiddenFromSearchEnginesCheck', () => {
  it('reports a blocking robots.txt and a root noindex, with file and line', async () => {
    const ctx = await contextFor({
      'package.json': '{"name":"shop"}',
      'public/robots.txt': 'User-agent: *\nDisallow: /\n',
      'index.html': '<html><head>\n<meta name="robots" content="noindex">\n</head></html>',
    });
    const result = await hiddenFromSearchEnginesCheck.run(ctx);
    expect(result.passed).toBe(false);
    expect(result.severity).toBe('medium');
    expect(result.locations).toEqual([
      { file: 'index.html', line: 2 },
      { file: 'public/robots.txt', line: 2 },
    ]);
    expect(getScoreAreaForCheckId(result.id)).toBe('quality');
  });

  it('passes an open site and does not look at single pages that opt out', async () => {
    const ctx = await contextFor({
      'public/robots.txt': 'User-agent: *\nAllow: /\nDisallow: /admin\n',
      'index.html': '<html><head><title>Shop</title></head></html>',
      'thanks/index.html': '<meta name="robots" content="noindex">',
    });
    const result = await hiddenFromSearchEnginesCheck.run(ctx);
    expect(result.passed).toBe(true);
    expect(result.skipped).toBeUndefined();
  });

  it('is left out of projects with no robots.txt or root page', async () => {
    const ctx = await contextFor({ 'main.py': 'print(1)\n' });
    expect(hiddenFromSearchEnginesCheck.appliesTo?.(ctx)).toBe(false);
  });
});
