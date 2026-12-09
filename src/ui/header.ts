import { sanitizeSingleLineForTerminal } from '../core/terminal-text.js';
import { getSymbols, type Painter, type TerminalCapabilities } from './style.js';
import { truncateVisible } from './text-layout.js';

export interface HeaderInfo {
  readonly version: string;
  readonly targetInput: string;
  readonly detected: string;
}

const MARGIN = '  ';

export function renderHeader(
  info: HeaderInfo,
  caps: TerminalCapabilities,
  painter: Painter,
): string {
  const symbols = getSymbols(caps);
  const ellipsis = caps.unicode ? '…' : '...';

  const safeVersion = sanitizeSingleLineForTerminal(info.version).trim();
  const safeTarget = sanitizeSingleLineForTerminal(info.targetInput).trim();
  const safeDetected = sanitizeSingleLineForTerminal(info.detected).trim();

  const title =
    safeVersion.length > 0
      ? `${MARGIN}${painter.bold('crashbuddy')} ${painter.dim(safeVersion)}`
      : `${MARGIN}${painter.bold('crashbuddy')}`;

  const subtitleText =
    safeDetected.length > 0
      ? `${safeTarget}  ${symbols.dot}  ${safeDetected}`
      : safeTarget;
  const subtitle = `${MARGIN}${painter.dim(subtitleText)}`;

  const line1 = truncateVisible(title, caps.width, ellipsis);
  const line2 = truncateVisible(subtitle, caps.width, ellipsis);

  return `${line1}\n${line2}\n\n`;
}
