import { NextRequest, NextResponse } from 'next/server';
import { getStore } from '@/lib/store';

// Bug 5: Double-spend race condition (TOCTOU across 50ms async delay)
export async function POST(request: NextRequest) {
  let amount = 60;
  let couponCode: string | undefined;
  let userKey = 'default';

  try {
    const body = (await request.json()) as {
      amount?: number;
      couponCode?: string;
      userId?: string;
    };
    if (typeof body.amount === 'number' && body.amount > 0) {
      amount = body.amount;
    }
    couponCode = body.couponCode;
    if (typeof body.userId === 'string' && body.userId.trim() !== '') {
      userKey = body.userId.trim();
    }
  } catch (error: unknown) {
    if (!(error instanceof SyntaxError)) {
      throw error;
    }
  }

  const store = getStore();
  if (!(userKey in store.userBalances)) {
    store.userBalances[userKey] = store.walletBalance;
  }

  const currentBalance = store.userBalances[userKey] ?? store.walletBalance;
  if (currentBalance < amount) {
    return NextResponse.json(
      { error: 'Insufficient balance', walletBalance: currentBalance },
      { status: 400 },
    );
  }

  await new Promise((resolve) => setTimeout(resolve, 50));

  const nextBalance = (store.userBalances[userKey] ?? store.walletBalance) - amount;
  store.userBalances[userKey] = nextBalance;
  if (userKey === 'default') {
    store.walletBalance = nextBalance;
  }

  if (couponCode && store.coupons[couponCode]) {
    store.coupons[couponCode].used = true;
  }

  return NextResponse.json({
    ok: true,
    redeemed: amount,
    walletBalance: nextBalance,
  });
}
