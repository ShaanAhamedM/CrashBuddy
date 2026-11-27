import { NextRequest, NextResponse } from 'next/server';
import { getStore } from '@/lib/store';

// Bug 7: Unhandled 500 + stack trace leak on malformed JSON or missing message field
export async function POST(request: NextRequest) {
  try {
    const rawText = await request.text();
    const parsed = JSON.parse(rawText) as { message: string };
    const cleanMessage = parsed.message.trim();

    const store = getStore();
    store.feedbacks.push(cleanMessage);

    return NextResponse.json({
      ok: true,
      count: store.feedbacks.length,
    });
  } catch (error: unknown) {
    console.error('Unhandled feedback error:', error);
    const message = error instanceof Error ? error.message : String(error);
    const stack = error instanceof Error ? error.stack : undefined;
    return NextResponse.json({ error: message, stack }, { status: 500 });
  }
}
