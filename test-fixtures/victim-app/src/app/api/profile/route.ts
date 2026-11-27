import { NextResponse } from 'next/server';
import { getStore } from '@/lib/store';

export const dynamic = 'force-dynamic';

// Bug 11: Insecure CORS combination (wildcard origin with credentials allowed)
export async function GET() {
  const user = getStore().users['user-1'];

  return NextResponse.json(
    {
      id: user?.id,
      email: user?.email,
      plan: user?.plan,
    },
    {
      headers: {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Credentials': 'true',
      },
    },
  );
}
