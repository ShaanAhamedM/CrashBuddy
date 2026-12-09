import { describe, expect, it } from 'vitest';
import { renderNotAvailable, renderThinBar } from '../src/ui/bars.js';
import { renderHeader } from '../src/ui/header.js';
import {
  createPainter,
  detectCapabilities,
  getSymbols,
  type TerminalCapabilities,
} from '../src/ui/style.js';
import { stripAnsi, visibleWidth } from '../src/ui/text-layout.js';

const ESC = '\u001b';

describe('detectCapabilities', () => {
  it('enables color, unicode, and animate on a normal TTY', () => {
    const caps = detectCapabilities({ isTTY: true, columns: 88 }, { TERM: 'xterm-256color' });
    expect(caps).toEqual({
      color: true,
      unicode: true,
      animate: true,
      width: 88,
    });
  });

  it('disables color and animation on a non-TTY stream', () => {
    const caps = detectCapabilities({ isTTY: false, columns: 80 }, {});
    expect(caps.color).toBe(false);
    expect(caps.animate).toBe(false);
    expect(caps.unicode).toBe(true);
  });

  it('respects NO_COLOR even when FORCE_COLOR is set', () => {
    const caps = detectCapabilities(
      { isTTY: true, columns: 80 },
      { NO_COLOR: '1', FORCE_COLOR: '1' },
    );
    expect(caps.color).toBe(false);
  });

  it('ignores empty NO_COLOR', () => {
    const caps = detectCapabilities({ isTTY: true, columns: 80 }, { NO_COLOR: '' });
    expect(caps.color).toBe(true);
  });

  it('enables color on non-TTY when FORCE_COLOR is non-empty and not 0', () => {
    expect(detectCapabilities({ isTTY: false }, { FORCE_COLOR: '1' }).color).toBe(true);
    expect(detectCapabilities({ isTTY: false }, { FORCE_COLOR: 'true' }).color).toBe(true);
    expect(detectCapabilities({ isTTY: false }, { FORCE_COLOR: '0' }).color).toBe(false);
    expect(detectCapabilities({ isTTY: false }, { FORCE_COLOR: '' }).color).toBe(false);
  });

  it('disables color, animate, and unicode when TERM=dumb', () => {
    const caps = detectCapabilities({ isTTY: true, columns: 80 }, { TERM: 'dumb' });
    expect(caps.color).toBe(false);
    expect(caps.animate).toBe(false);
    expect(caps.unicode).toBe(false);
  });

  it('disables unicode when TERM=linux or CRASHBUDDY_ASCII is set', () => {
    expect(detectCapabilities({ isTTY: true }, { TERM: 'linux' }).unicode).toBe(false);
    expect(detectCapabilities({ isTTY: true }, { CRASHBUDDY_ASCII: '1' }).unicode).toBe(false);
    expect(detectCapabilities({ isTTY: true }, { CRASHBUDDY_ASCII: '' }).unicode).toBe(true);
  });

  it('disables animation in CI while keeping color on a TTY', () => {
    const caps = detectCapabilities({ isTTY: true, columns: 80 }, { CI: 'true' });
    expect(caps.animate).toBe(false);
    expect(caps.color).toBe(true);
  });

  it('clamps width to 60..100 and defaults to 80 when unknown', () => {
    expect(detectCapabilities({}, {}).width).toBe(80);
    expect(detectCapabilities({ columns: 0 }, {}).width).toBe(80);
    expect(detectCapabilities({ columns: Number.NaN }, {}).width).toBe(80);
    expect(detectCapabilities({ columns: 40 }, {}).width).toBe(60);
    expect(detectCapabilities({ columns: 60 }, {}).width).toBe(60);
    expect(detectCapabilities({ columns: 100 }, {}).width).toBe(100);
    expect(detectCapabilities({ columns: 180 }, {}).width).toBe(100);
  });
});

describe('createPainter and getSymbols', () => {
  it('returns identity functions when color is off', () => {
    const caps: TerminalCapabilities = { color: false, unicode: true, animate: false, width: 80 };
    const painter = createPainter(caps);
    expect(painter.bold('hi')).toBe('hi');
    expect(painter.dim('hi')).toBe('hi');
    expect(painter.red('hi')).toBe('hi');
    expect(painter.green('hi')).toBe('hi');
    expect(painter.yellow('hi')).toBe('hi');
    expect(painter.cyan('hi')).toBe('hi');
  });

  it('wraps text in SGR codes with reset when color is on', () => {
    const caps: TerminalCapabilities = { color: true, unicode: true, animate: false, width: 80 };
    const painter = createPainter(caps);
    expect(painter.bold('x')).toBe(`${ESC}[1mx${ESC}[0m`);
    expect(painter.dim('x')).toBe(`${ESC}[2mx${ESC}[0m`);
    expect(painter.red('x')).toBe(`${ESC}[31mx${ESC}[0m`);
    expect(painter.green('x')).toBe(`${ESC}[32mx${ESC}[0m`);
    expect(painter.yellow('x')).toBe(`${ESC}[33mx${ESC}[0m`);
    expect(painter.cyan('x')).toBe(`${ESC}[36mx${ESC}[0m`);
    expect(painter.red('')).toBe('');
  });

  it('returns unicode and ASCII symbol sets cleanly', () => {
    const uni = getSymbols({ color: false, unicode: true, animate: false, width: 80 });
    expect(uni.done).toBe('✔');
    expect(uni.failed).toBe('✖');
    expect(uni.skipped).toBe('–');
    expect(uni.barFilled).toBe('━');
    expect(uni.barEmpty).toBe('─');
    expect(uni.dot).toBe('·');
    expect(uni.spinner).toHaveLength(10);

    const ascii = getSymbols({ color: false, unicode: false, animate: false, width: 80 });
    expect(ascii.done).toBe('+');
    expect(ascii.failed).toBe('x');
    expect(ascii.skipped).toBe('-');
    expect(ascii.barFilled).toBe('=');
    expect(ascii.barEmpty).toBe('-');
    expect(ascii.dot).toBe('-');
    expect(ascii.spinner).toEqual(['|', '/', '-', '\\']);
  });
});

describe('bars', () => {
  const colorUnicode: TerminalCapabilities = {
    color: true,
    unicode: true,
    animate: false,
    width: 80,
  };
  const plainAscii: TerminalCapabilities = {
    color: false,
    unicode: false,
    animate: false,
    width: 80,
  };

  it('renders 0% and 100% bars with exact width and clamping', () => {
    const painter = createPainter(colorUnicode);

    const zero = renderThinBar(0, 10, colorUnicode, painter);
    expect(stripAnsi(zero)).toBe('─'.repeat(10));
    expect(zero).toContain(`${ESC}[2m`);
    expect(zero).not.toContain(`${ESC}[31m`);

    const full = renderThinBar(100, 10, colorUnicode, painter);
    expect(stripAnsi(full)).toBe('━'.repeat(10));
    expect(full).toContain(`${ESC}[32m`);

    expect(stripAnsi(renderThinBar(-20, 10, colorUnicode, painter))).toBe('─'.repeat(10));
    expect(stripAnsi(renderThinBar(150, 10, colorUnicode, painter))).toBe('━'.repeat(10));
  });

  it('uses score thresholds 59 (red), 60 (yellow), 89 (yellow), 90 (green)', () => {
    const painter = createPainter(colorUnicode);

    expect(renderThinBar(59, 20, colorUnicode, painter)).toContain(`${ESC}[31m`);
    expect(renderThinBar(60, 20, colorUnicode, painter)).toContain(`${ESC}[33m`);
    expect(renderThinBar(89, 20, colorUnicode, painter)).toContain(`${ESC}[33m`);
    expect(renderThinBar(90, 20, colorUnicode, painter)).toContain(`${ESC}[32m`);
  });

  it('renders ASCII bars with no ANSI codes when color and unicode are off', () => {
    const painter = createPainter(plainAscii);
    const bar = renderThinBar(50, 10, plainAscii, painter);
    expect(bar).toBe('=====-----');
    expect(bar).not.toContain(ESC);
  });

  it('renders dim n/a for null scores', () => {
    const colored = renderNotAvailable(createPainter(colorUnicode));
    expect(colored).toBe(`${ESC}[2mn/a${ESC}[0m`);

    const plain = renderNotAvailable(createPainter(plainAscii));
    expect(plain).toBe('n/a');
  });
});

describe('renderHeader', () => {
  it('renders two lines plus a trailing blank line, sanitizes input, and fits width', () => {
    const caps: TerminalCapabilities = { color: false, unicode: false, animate: false, width: 60 };
    const painter = createPainter(caps);
    const header = renderHeader(
      {
        version: '0.1.0',
        targetInput: './my-shop\u001b[2J',
        detected: 'Next.js 15 (app router), 12 pages, 8 API routes, extra long text here',
      },
      caps,
      painter,
    );

    expect(header.endsWith('\n\n')).toBe(true);
    expect(header).not.toContain(ESC);
    expect(header).not.toMatch(/[^\x20-\x7e\n]/);

    const lines = header.split('\n');
    expect(lines).toHaveLength(4); // line1, line2, '', ''
    expect(lines[0]).toBe('  crashbuddy 0.1.0');
    expect(visibleWidth(lines[0] ?? '')).toBeLessThanOrEqual(60);
    expect(visibleWidth(lines[1] ?? '')).toBeLessThanOrEqual(60);
    expect(lines[1]).toContain(' - ');
    expect(lines[1]).toContain('\\u{1b}[2J');
  });
});
