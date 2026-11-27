import { NextResponse } from 'next/server';
import { getStore } from '@/lib/store';

export const dynamic = 'force-dynamic';

// Bug 1: Open admin endpoint with zero authentication or role check
export async function GET() {
  const users = Object.values(getStore().users).map((user) => ({
    id: user.id,
    email: user.email,
    name: user.name,
    role: user.role,
    plan: user.plan,
  }));

  return NextResponse.json({ users });
}
