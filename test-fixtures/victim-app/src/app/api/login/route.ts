import { NextRequest, NextResponse } from 'next/server';
import { getStore } from '@/lib/store';

// Bug 6: Missing rate limiting — allows unlimited brute-force login attempts
export async function POST(request: NextRequest) {
  const body = (await request.json()) as { email?: string; password?: string };
  const store = getStore();
  store.loginAttempts += 1;

  const matched = Object.values(store.users).find(
    (user) => user.email === body.email && user.password === body.password,
  );

  if (!matched) {
    return NextResponse.json(
      { ok: false, error: 'Invalid credentials', attempts: store.loginAttempts },
      { status: 401 },
    );
  }

  return NextResponse.json({
    ok: true,
    userId: matched.id,
    role: matched.role,
    attempts: store.loginAttempts,
  });
}
