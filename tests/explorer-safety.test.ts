import { describe, expect, it } from 'vitest';
import { shouldBlockRequest } from '../src/explorer/request-guard.js';
import { isRiskyLabel, isRiskyPath } from '../src/harness/risky-actions.js';

describe('isRiskyPath', () => {
  it.each([
    '/logout',
    '/sign-out',
    '/account/delete',
    '/items/remove/3',
    '/api/reset-password',
    '/cart/checkout',
    '/payments',
    '/subscription/cancel',
    '/users/42/deactivate',
    '/clear',
  ])('flags %s', (path) => {
    expect(isRiskyPath(path)).toBe(true);
  });

  it.each(['/', '/about', '/products/blue-shirt', '/api/items'])('allows %s', (path) => {
    expect(isRiskyPath(path)).toBe(false);
  });

  it('errs on the careful side when a risky word is a whole segment word', () => {
    expect(isRiskyPath('/blog/how-to-reset-your-habits')).toBe(true);
  });

  it('does not flag words that only contain a risky word', () => {
    expect(isRiskyPath('/deletedpages')).toBe(false);
    expect(isRiskyPath('/payroll')).toBe(false);
    expect(isRiskyPath('/ordering')).toBe(false);
  });
});

describe('isRiskyLabel', () => {
  it.each([
    'Log out',
    'LOGOUT',
    'Sign out',
    'Delete account',
    'Remove item',
    'Unsubscribe',
    'Subscribe to our newsletter',
    'Pay now',
    'Checkout',
    'Buy now',
    'Place order',
    'Cancel subscription',
    'Reset password',
    'Invite a friend',
    'Donate',
    'Transfer funds',
  ])('flags "%s"', (label) => {
    expect(isRiskyLabel(label)).toBe(true);
  });

  it.each([
    'Save',
    'Next',
    'Add to list',
    'Search',
    'Contact us',
    'Read more',
    'Create account',
    'Log in',
  ])('allows "%s"', (label) => {
    expect(isRiskyLabel(label)).toBe(false);
  });

  it('only reads the start of very long text', () => {
    expect(isRiskyLabel(`${'a '.repeat(150)}delete`)).toBe(false);
    expect(isRiskyLabel(`delete ${'a '.repeat(150)}`)).toBe(true);
  });
});

describe('shouldBlockRequest', () => {
  const origin = 'http://127.0.0.1:3000';
  const page = { method: 'GET', isNavigation: true } as const;

  it('allows everything on the app itself, including writes and navigations', () => {
    expect(shouldBlockRequest({ ...page, url: `${origin}/pricing` }, origin)).toBe(false);
    expect(
      shouldBlockRequest(
        { url: `${origin}/api/items`, method: 'POST', isNavigation: false },
        origin,
      ),
    ).toBe(false);
  });

  it('allows read-only page resources from other sites so pages do not break', () => {
    const font = { url: 'https://fonts.example.test/a.woff2', method: 'GET', isNavigation: false };
    expect(shouldBlockRequest(font, origin)).toBe(false);
    expect(shouldBlockRequest({ ...font, method: 'head' }, origin)).toBe(false);
  });

  it('blocks leaving the site and writing to other sites', () => {
    expect(shouldBlockRequest({ ...page, url: 'https://pay.example.test/checkout' }, origin)).toBe(
      true,
    );
    expect(
      shouldBlockRequest(
        { url: 'https://analytics.example.test/collect', method: 'POST', isNavigation: false },
        origin,
      ),
    ).toBe(true);
    expect(
      shouldBlockRequest(
        { url: 'http://127.0.0.1:4000/', method: 'GET', isNavigation: true },
        origin,
      ),
    ).toBe(true);
  });

  it('allows inline data and blocks addresses it cannot read', () => {
    expect(shouldBlockRequest({ ...page, url: 'data:text/html,hi' }, origin)).toBe(false);
    expect(shouldBlockRequest({ ...page, url: 'blob:http://127.0.0.1:3000/abc' }, origin)).toBe(
      false,
    );
    expect(shouldBlockRequest({ ...page, url: 'not a url' }, origin)).toBe(true);
  });
});
