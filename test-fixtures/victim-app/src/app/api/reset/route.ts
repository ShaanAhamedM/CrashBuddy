import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { NextResponse } from 'next/server';
import { resetStore } from '@/lib/store';

const SAFE_RESET_RM_CODES = new Set(['ENOENT', 'ENOTDIR', 'ENOTEMPTY', 'EBUSY', 'EPERM']);

export async function POST() {
  const store = resetStore();
  try {
    rmSync(join(process.cwd(), 'uploads'), { recursive: true, force: true });
  } catch (cleanupError: unknown) {
    const code =
      cleanupError instanceof Error && 'code' in cleanupError
        ? String(cleanupError.code)
        : undefined;
    if (code === undefined || !SAFE_RESET_RM_CODES.has(code)) {
      throw cleanupError;
    }
  }
  return NextResponse.json({
    ok: true,
    walletBalance: store.walletBalance,
    loginAttempts: store.loginAttempts,
  });
}
