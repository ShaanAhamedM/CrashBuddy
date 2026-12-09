import { describe, expect, it } from 'vitest';
import {
  padEndVisible,
  padStartVisible,
  stripAnsi,
  truncateVisible,
  visibleWidth,
  wrapText,
} from '../src/ui/text-layout.js';

const ESC = '\u001b';

describe('stripAnsi', () => {
  it('removes SGR and cursor CSI sequences', () => {
    const input = `${ESC}[1m${ESC}[36mhello${ESC}[0m ${ESC}[2Kworld`;
    expect(stripAnsi(input)).toBe('hello world');
  });
});

describe('visibleWidth', () => {
  it('ignores ANSI codes and counts ASCII characters as 1', () => {
    expect(visibleWidth(`${ESC}[31merror${ESC}[0m`)).toBe(5);
    expect(visibleWidth('hello')).toBe(5);
  });

  it('counts East Asian wide characters and emoji as 2 and combining marks as 0', () => {
    expect(visibleWidth('漢')).toBe(2);
    expect(visibleWidth('日本語')).toBe(6);
    expect(visibleWidth('😀')).toBe(2);
    expect(visibleWidth('a\u0301')).toBe(1);
    expect(visibleWidth('\u0301')).toBe(0);
  });

  it('counts CLI symbols as width 1', () => {
    expect(visibleWidth('✔')).toBe(1);
    expect(visibleWidth('✖')).toBe(1);
    expect(visibleWidth('–')).toBe(1);
    expect(visibleWidth('━')).toBe(1);
    expect(visibleWidth('─')).toBe(1);
    expect(visibleWidth('·')).toBe(1);
    expect(visibleWidth('⠋')).toBe(1);
  });
});

describe('padEndVisible and padStartVisible', () => {
  it('pads based on visible width rather than raw ANSI length', () => {
    const styled = `${ESC}[32mhi${ESC}[0m`;
    expect(visibleWidth(padEndVisible(styled, 6))).toBe(6);
    expect(stripAnsi(padEndVisible(styled, 6))).toBe('hi    ');

    expect(visibleWidth(padStartVisible(styled, 6))).toBe(6);
    expect(stripAnsi(padStartVisible(styled, 6))).toBe('    hi');
  });

  it('does not truncate when text is already wider than target', () => {
    expect(padEndVisible('abcdef', 3)).toBe('abcdef');
    expect(padStartVisible('abcdef', 3)).toBe('abcdef');
  });
});

describe('truncateVisible', () => {
  it('returns text unchanged when it fits', () => {
    expect(truncateVisible('hello', 5)).toBe('hello');
    expect(truncateVisible('hello', 10)).toBe('hello');
  });

  it('truncates plain text with unicode or ASCII ellipsis', () => {
    expect(truncateVisible('hello world', 6)).toBe('hello…');
    expect(truncateVisible('hello world', 8, '...')).toBe('hello...');
  });

  it('never cuts an ANSI sequence in half and appends a reset when cutting inside a style', () => {
    const styled = `${ESC}[31mvery long red message${ESC}[0m`;
    const cut = truncateVisible(styled, 10, '...');
    expect(visibleWidth(cut)).toBeLessThanOrEqual(10);
    expect(stripAnsi(cut)).toBe('very lo...');
    expect(cut.startsWith(`${ESC}[31m`)).toBe(true);
    expect(cut.endsWith(`${ESC}[0m`)).toBe(true);
  });

  it('respects wide CJK characters without exceeding target width', () => {
    const cut = truncateVisible('日本語テスト', 7, '…');
    expect(visibleWidth(cut)).toBeLessThanOrEqual(7);
    expect(cut).toBe('日本語…');
  });

  it('handles zero or very small widths gracefully', () => {
    expect(truncateVisible('hello', 0)).toBe('');
    expect(truncateVisible('hello', 2, '...')).toBe('..');
  });
});

describe('wrapText', () => {
  it('wraps words to width with no blank first line', () => {
    const lines = wrapText('   Catch the parse error and return a plain 400.', 20);
    expect(lines.length).toBeGreaterThan(1);
    expect(lines[0]).not.toBe('');
    for (const line of lines) {
      expect(visibleWidth(line)).toBeLessThanOrEqual(20);
    }
    expect(lines.join(' ')).toBe('Catch the parse error and return a plain 400.');
  });

  it('hard-breaks words longer than the available width', () => {
    const lines = wrapText('supercalifragilisticexpialidocious', 10);
    expect(lines).toEqual(['supercalif', 'ragilistic', 'expialidoc', 'ious']);
  });

  it('returns empty array for blank input', () => {
    expect(wrapText('   \n  ', 20)).toEqual([]);
  });
});
