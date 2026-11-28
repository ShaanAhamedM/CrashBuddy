import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { NextResponse } from 'next/server';
import { resetStore } from '@/lib/store';

export async function POST() {
  const store = resetStore();
  try {
    rmSync(join(process.cwd(), 'uploads'), { recursive: true, force: true });
  } catch (cleanupError: unknown) {
    if (cleanupError instanceof Error) {
      // Ignore cleanup errors during store reset.
    }
  }
  return NextResponse.json({
    ok: true,
    walletBalance: store.walletBalance,
    loginAttempts: store.loginAttempts,
  });
}
