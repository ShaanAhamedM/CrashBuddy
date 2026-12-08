export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function parseJsonRecord(jsonText: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(jsonText);
  if (!isPlainRecord(parsed)) {
    throw new Error('Expected JSON object.');
  }
  return parsed;
}
