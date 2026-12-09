const ESC = '\u001b';
const RESET = `${ESC}[0m`;

const DEFAULT_WIDTH = 80;
const MIN_WIDTH = 60;
const MAX_WIDTH = 100;

export interface TerminalCapabilities {
  readonly color: boolean;
  readonly unicode: boolean;
  readonly animate: boolean;
  readonly width: number;
}

export interface CapabilityStream {
  readonly isTTY?: boolean;
  readonly columns?: number;
}

export interface Painter {
  readonly bold: (text: string) => string;
  readonly dim: (text: string) => string;
  readonly red: (text: string) => string;
  readonly green: (text: string) => string;
  readonly yellow: (text: string) => string;
  readonly cyan: (text: string) => string;
}

export interface Symbols {
  readonly done: string;
  readonly failed: string;
  readonly skipped: string;
  readonly spinner: readonly string[];
  readonly barFilled: string;
  readonly barEmpty: string;
  readonly dot: string;
}

function isNonEmpty(value: string | undefined): boolean {
  return value !== undefined && value.length > 0;
}

function clampWidth(columns: number | undefined): number {
  if (typeof columns !== 'number' || !Number.isFinite(columns) || columns <= 0) {
    return DEFAULT_WIDTH;
  }
  return Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, Math.floor(columns)));
}

export function detectCapabilities(
  stream: CapabilityStream,
  env: Readonly<Record<string, string | undefined>>,
): TerminalCapabilities {
  const isTTY = stream.isTTY === true;
  const term = (env.TERM ?? '').trim().toLowerCase();
  const isDumbTerm = term === 'dumb';

  const noColor = isNonEmpty(env.NO_COLOR);
  const forceColor = isNonEmpty(env.FORCE_COLOR) && env.FORCE_COLOR !== '0';

  const color = noColor ? false : forceColor ? true : isTTY && !isDumbTerm;
  const animate = isTTY && !isNonEmpty(env.CI) && !isDumbTerm;
  const unicode = !isNonEmpty(env.CRASHBUDDY_ASCII) && !isDumbTerm && term !== 'linux';
  const width = clampWidth(stream.columns);

  return { color, unicode, animate, width };
}

function identity(text: string): string {
  return text;
}

function wrapSgr(code: string): (text: string) => string {
  const open = `${ESC}[${code}m`;
  return (text: string): string => {
    if (text.length === 0) {
      return '';
    }
    return `${open}${text}${RESET}`;
  };
}

export function createPainter(caps: TerminalCapabilities): Painter {
  if (!caps.color) {
    return {
      bold: identity,
      dim: identity,
      red: identity,
      green: identity,
      yellow: identity,
      cyan: identity,
    };
  }

  return {
    bold: wrapSgr('1'),
    dim: wrapSgr('2'),
    red: wrapSgr('31'),
    green: wrapSgr('32'),
    yellow: wrapSgr('33'),
    cyan: wrapSgr('36'),
  };
}

const UNICODE_SYMBOLS: Symbols = {
  done: '✔',
  failed: '✖',
  skipped: '–',
  spinner: ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'],
  barFilled: '━',
  barEmpty: '─',
  dot: '·',
};

const ASCII_SYMBOLS: Symbols = {
  done: '+',
  failed: 'x',
  skipped: '-',
  spinner: ['|', '/', '-', '\\'],
  barFilled: '=',
  barEmpty: '-',
  dot: '-',
};

export function getSymbols(caps: TerminalCapabilities): Symbols {
  return caps.unicode ? UNICODE_SYMBOLS : ASCII_SYMBOLS;
}
