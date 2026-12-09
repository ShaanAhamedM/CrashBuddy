/**
 * Shared AbortSignal helpers used across CrashBuddy checks and probe utilities.
 */

const DEFAULT_ABORT_MESSAGE = 'Operation aborted.';

/** Returns true when an optional AbortSignal has transitioned to the aborted state. */
export function isSignalAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

/**
 * Extracts a throwable Error representing the abort reason of `signal`, returning
 * `signal.reason` directly when it is already an `Error`, wrapping a non-empty string
 * reason, or falling back to `fallbackMessage`.
 */
export function createAbortError(
  signal: AbortSignal | undefined,
  fallbackMessage: string = DEFAULT_ABORT_MESSAGE,
): Error {
  const reason: unknown = signal?.reason;
  if (reason instanceof Error) {
    return reason;
  }
  return new Error(
    typeof reason === 'string' && reason.trim() !== '' ? reason : fallbackMessage,
  );
}

/** Throws the abort Error from `createAbortError` if `signal` is already aborted. */
export function throwIfAborted(
  signal: AbortSignal | undefined,
  fallbackMessage: string = DEFAULT_ABORT_MESSAGE,
): void {
  if (isSignalAborted(signal)) {
    throw createAbortError(signal, fallbackMessage);
  }
}
