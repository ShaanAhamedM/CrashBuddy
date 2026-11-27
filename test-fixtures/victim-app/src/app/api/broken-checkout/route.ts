import { NextResponse } from 'next/server';

// Bug 12 (API half): Broken checkout endpoint always returns HTTP 500
export async function POST() {
  return NextResponse.json(
    { error: 'Checkout service crashed: database connection pool exhausted' },
    { status: 500 },
  );
}
