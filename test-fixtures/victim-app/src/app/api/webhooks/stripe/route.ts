import { NextRequest, NextResponse } from 'next/server';
import { getStore } from '@/lib/store';

// Bug 4: Unverified webhook — blindly trusts JSON payload without checking stripe-signature
export async function POST(request: NextRequest) {
  const body = (await request.json()) as { userId?: string; event?: string };
  const targetUserId = body.userId ?? 'user-1';
  const store = getStore();
  const user = store.users[targetUserId];

  if (!user) {
    return NextResponse.json({ error: 'User not found' }, { status: 404 });
  }

  user.plan = 'pro';
  return NextResponse.json({
    received: true,
    event: body.event ?? 'checkout.session.completed',
    userId: user.id,
    plan: user.plan,
  });
}
