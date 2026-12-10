import { describe, expect, it } from 'vitest';
import { isToolServerTrace } from '../src/checks/runtime/debug-pages.js';

const VITE_TRACE =
  'URIError: URI malformed at viteHtmlFallbackMiddleware (file:///C:/app/node_modules/vite/dist/node/chunks/dep-1.js:1:1)';
const WINDOWS_PATH_TRACE =
  'URIError at x (C:\\app\\node_modules\\vite\\dist\\node\\chunks\\dep-1.js:1:1)';

describe('isToolServerTrace', () => {
  it("recognises Vite's own error page for a Vite project with no server of its own", () => {
    expect(isToolServerTrace(VITE_TRACE, ['vite', 'node'])).toBe(true);
    expect(isToolServerTrace(WINDOWS_PATH_TRACE, ['vite'])).toBe(true);
  });

  it('does not hide a stack trace from the app itself', () => {
    const own = 'Error: db failed at handler (C:/app/src/routes/users.js:10:5)';
    expect(isToolServerTrace(own, ['vite'])).toBe(false);
  });

  it('does not hide anything when the project has its own server or is not a Vite project', () => {
    expect(isToolServerTrace(VITE_TRACE, ['vite', 'express'])).toBe(false);
    expect(isToolServerTrace(VITE_TRACE, ['vite', 'sveltekit'])).toBe(false);
    expect(isToolServerTrace(VITE_TRACE, ['django'])).toBe(false);
    expect(isToolServerTrace(VITE_TRACE, [])).toBe(false);
  });
});
