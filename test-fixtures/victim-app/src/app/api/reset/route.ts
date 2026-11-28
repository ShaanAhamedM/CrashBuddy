import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { NextResponse } from 'next/server';
import { resetStore } from '@/lib/store';

export async function POST() {
  const store = resetStore();
  try {
    rmSync(join(process.cwd(), 'uploads'), { recursive: true, force: true });
  } catch (cleanupError: unknown) {
    const code =
      cleanupError instanceof Error && 'code' in cleanupError ? cleanupError.code : undefined;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      throw cleanupError;
    }
  }
  return NextResponse.json({
    ok: true,
    walletBalance: store.walletBalance,
    loginAttempts: store.loginAttempts,
  });
}
