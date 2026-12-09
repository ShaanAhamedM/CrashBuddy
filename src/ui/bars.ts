import { getSymbols, type Painter, type TerminalCapabilities } from './style.js';

function colorByScore(score: number, painter: Painter): (text: string) => string {
  if (score >= 90) {
    return painter.green;
  }
  if (score >= 60) {
    return painter.yellow;
  }
  return painter.red;
}

export function renderThinBar(
  percent: number,
  width: number,
  caps: TerminalCapabilities,
  painter: Painter,
): string {
  const safeWidth = Math.max(0, Math.floor(width));
  if (safeWidth === 0) {
    return '';
  }

  const clamped = Number.isFinite(percent) ? Math.max(0, Math.min(100, percent)) : 0;
  const filledCount = Math.round((clamped / 100) * safeWidth);
  const emptyCount = safeWidth - filledCount;

  const symbols = getSymbols(caps);
  const filled =
    filledCount > 0 ? colorByScore(clamped, painter)(symbols.barFilled.repeat(filledCount)) : '';
  const empty = emptyCount > 0 ? painter.dim(symbols.barEmpty.repeat(emptyCount)) : '';

  return `${filled}${empty}`;
}

export function renderNotAvailable(painter: Painter): string {
  return painter.dim('n/a');
}
