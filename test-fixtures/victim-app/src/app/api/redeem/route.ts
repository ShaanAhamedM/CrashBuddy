import { NextRequest, NextResponse } from 'next/server';
import { getStore } from '@/lib/store';

// Bug 5: Double-spend race condition (TOCTOU across 50ms async delay)
export async function POST(request: NextRequest) {
  let amount = 60;
  let couponCode: string | undefined;

  try {
    const body = (await request.json()) as { amount?: number; couponCode?: string };
    if (typeof body.amount === 'number' && body.amount > 0) {
      amount = body.amount;
    }
    couponCode = body.couponCode;
  } catch (error: unknown) {
    if (!(error instanceof SyntaxError)) {
      throw error;
    }
  }

  const store = getStore();
  if (store.walletBalance < amount) {
    return NextResponse.json(
      { error: 'Insufficient balance', walletBalance: store.walletBalance },
      { status: 400 },
    );
  }

  await new Promise((resolve) => setTimeout(resolve, 50));

  store.walletBalance -= amount;
  if (couponCode && store.coupons[couponCode]) {
    store.coupons[couponCode].used = true;
  }

  return NextResponse.json({
    ok: true,
    redeemed: amount,
    walletBalance: store.walletBalance,
  });
}
