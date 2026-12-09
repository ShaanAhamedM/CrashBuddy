const ESC = '\u001b';
const BEL = '\u0007';
const RESET = `${ESC}[0m`;

// Matches ANSI CSI sequences (ESC [ ... final-byte) and OSC sequences (ESC ] ... BEL/ST).
const ANSI_PATTERN = `${ESC}(?:\\[[0-?]*[ -/]*[@-~]|\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\))`;
const ANSI_RE = new RegExp(ANSI_PATTERN, 'g');
const ANSI_TOKEN_RE = new RegExp(`(${ANSI_PATTERN})`, 'g');
const SGR_RESET_RE = new RegExp(`^${ESC}\\[0?m$`);
const SGR_RE = new RegExp(`^${ESC}\\[[0-9;]*m$`);

const ZERO_WIDTH_CLUSTER_RE = /^[\p{Cc}\p{Cf}\p{Mn}\p{Me}]+$/u;
const EMOJI_PRESENTATION_RE = /\p{Emoji_Presentation}/u;
const EXTENDED_PICTOGRAPHIC_RE = /\p{Extended_Pictographic}/u;
const COMBINING_OR_CONTROL_RE = /^[\p{Cc}\p{Cf}\p{Mn}\p{Me}]$/u;

const graphemeSegmenter = new Intl.Segmenter('en', { granularity: 'grapheme' });

/**
 * Returns true for East Asian Wide and Fullwidth Unicode code points that occupy
 * two monospace terminal cells.
 */
function isFullwidthCodePoint(cp: number): boolean {
  if (cp < 0x1100) {
    return false;
  }
  return (
    cp <= 0x115f || // Hangul Jamo init. consonants
    cp === 0x2329 ||
    cp === 0x232a ||
    (cp >= 0x2e80 && cp <= 0x303e) || // CJK Radicals .. CJK Symbols
    (cp >= 0x3040 && cp <= 0x3247) || // Hiragana, Katakana, Bopomofo, Enclosed CJK
    (cp >= 0x3250 && cp <= 0x4dbf) || // Enclosed CJK .. CJK Ext A
    (cp >= 0x4e00 && cp <= 0xa4cf) || // CJK Unified Ideographs .. Yi
    (cp >= 0xa960 && cp <= 0xa97c) || // Hangul Jamo Extended-A
    (cp >= 0xac00 && cp <= 0xd7a3) || // Hangul Syllables
    (cp >= 0xf900 && cp <= 0xfaff) || // CJK Compatibility Ideographs
    (cp >= 0xfe10 && cp <= 0xfe19) || // Vertical Forms
    (cp >= 0xfe30 && cp <= 0xfe6b) || // CJK Compatibility Forms .. Small Forms
    (cp >= 0xff01 && cp <= 0xff60) || // Fullwidth ASCII variants
    (cp >= 0xffe0 && cp <= 0xffe6) || // Fullwidth symbol variants
    (cp >= 0x1b000 && cp <= 0x1b001) || // Kana Supplement
    (cp >= 0x1f200 && cp <= 0x1f251) || // Enclosed Ideographic Supplement
    (cp >= 0x20000 && cp <= 0x3fffd) // CJK Unified Ideographs Ext B..G
  );
}

function graphemeWidth(segment: string): number {
  if (segment.length === 0 || ZERO_WIDTH_CLUSTER_RE.test(segment)) {
    return 0;
  }
  if (
    EMOJI_PRESENTATION_RE.test(segment) ||
    (EXTENDED_PICTOGRAPHIC_RE.test(segment) && segment.includes('\uFE0F'))
  ) {
    return 2;
  }

  for (const ch of segment) {
    if (COMBINING_OR_CONTROL_RE.test(ch)) {
      continue;
    }
    const cp = ch.codePointAt(0);
    if (cp !== undefined && isFullwidthCodePoint(cp)) {
      return 2;
    }
    return 1;
  }

  return 0;
}

export function stripAnsi(text: string): string {
  return text.replace(ANSI_RE, '');
}

export function visibleWidth(text: string): number {
  const plain = stripAnsi(text);
  let width = 0;
  for (const { segment } of graphemeSegmenter.segment(plain)) {
    width += graphemeWidth(segment);
  }
  return width;
}

export function padEndVisible(text: string, width: number, fillChar = ' '): string {
  const current = visibleWidth(text);
  if (current >= width) {
    return text;
  }
  return `${text}${fillChar.repeat(width - current)}`;
}

export function padStartVisible(text: string, width: number, fillChar = ' '): string {
  const current = visibleWidth(text);
  if (current >= width) {
    return text;
  }
  return `${fillChar.repeat(width - current)}${text}`;
}

function takeVisiblePrefix(plain: string, maxWidth: number): string {
  let out = '';
  let used = 0;
  for (const { segment } of graphemeSegmenter.segment(plain)) {
    const w = graphemeWidth(segment);
    if (used + w > maxWidth) {
      break;
    }
    out += segment;
    used += w;
  }
  return out;
}

export function truncateVisible(text: string, width: number, ellipsis = '…'): string {
  const maxWidth = Math.floor(width);
  if (maxWidth <= 0) {
    return '';
  }
  if (visibleWidth(text) <= maxWidth) {
    return text;
  }

  const ellipsisWidth = visibleWidth(ellipsis);
  if (ellipsisWidth >= maxWidth) {
    return takeVisiblePrefix(stripAnsi(ellipsis), maxWidth);
  }

  const budget = maxWidth - ellipsisWidth;
  const parts = text.split(ANSI_TOKEN_RE);

  let out = '';
  let used = 0;
  let styleOpen = false;
  let truncated = false;

  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    if (part === undefined || part.length === 0) {
      continue;
    }

    if (i % 2 === 1) {
      // ANSI escape sequence token.
      out += part;
      if (SGR_RESET_RE.test(part)) {
        styleOpen = false;
      } else if (SGR_RE.test(part)) {
        styleOpen = true;
      }
      continue;
    }

    for (const { segment } of graphemeSegmenter.segment(part)) {
      const w = graphemeWidth(segment);
      if (used + w > budget) {
        truncated = true;
        break;
      }
      out += segment;
      used += w;
    }

    if (truncated) {
      break;
    }
  }

  out += ellipsis;
  if (styleOpen) {
    out += RESET;
  }
  return out;
}

function hardBreakWord(word: string, maxWidth: number): string[] {
  const chunks: string[] = [];
  let current = '';
  let currentWidth = 0;

  for (const { segment } of graphemeSegmenter.segment(word)) {
    const w = graphemeWidth(segment);
    if (currentWidth > 0 && currentWidth + w > maxWidth) {
      chunks.push(current);
      current = segment;
      currentWidth = w;
    } else {
      current += segment;
      currentWidth += w;
    }
  }

  if (current.length > 0) {
    chunks.push(current);
  }

  return chunks;
}

export function wrapText(text: string, width: number): string[] {
  const maxWidth = Math.max(1, Math.floor(width));
  const lines: string[] = [];
  const paragraphs = text.replace(/\r\n/g, '\n').split('\n');

  for (const paragraph of paragraphs) {
    const words = paragraph.trim().split(/\s+/).filter((word) => word.length > 0);
    if (words.length === 0) {
      continue;
    }

    let currentLine = '';
    let currentWidth = 0;

    for (const word of words) {
      const wordWidth = visibleWidth(word);

      if (currentWidth === 0) {
        if (wordWidth <= maxWidth) {
          currentLine = word;
          currentWidth = wordWidth;
        } else {
          const broken = hardBreakWord(word, maxWidth);
          for (let i = 0; i < broken.length - 1; i += 1) {
            const chunk = broken[i];
            if (chunk !== undefined) {
              lines.push(chunk);
            }
          }
          const last = broken[broken.length - 1] ?? '';
          currentLine = last;
          currentWidth = visibleWidth(last);
        }
        continue;
      }

      if (currentWidth + 1 + wordWidth <= maxWidth) {
        currentLine = `${currentLine} ${word}`;
        currentWidth += 1 + wordWidth;
        continue;
      }

      lines.push(currentLine);

      if (wordWidth <= maxWidth) {
        currentLine = word;
        currentWidth = wordWidth;
      } else {
        const broken = hardBreakWord(word, maxWidth);
        for (let i = 0; i < broken.length - 1; i += 1) {
          const chunk = broken[i];
          if (chunk !== undefined) {
            lines.push(chunk);
          }
        }
        const last = broken[broken.length - 1] ?? '';
        currentLine = last;
        currentWidth = visibleWidth(last);
      }
    }

    if (currentLine.length > 0) {
      lines.push(currentLine);
    }
  }

  return lines;
}
