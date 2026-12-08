/**
 * Returns true if `value` contains any ASCII C0 control character (`0x00`–`0x1f`) or DEL (`0x7f`).
 */
export function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}
