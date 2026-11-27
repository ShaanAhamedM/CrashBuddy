import { NextRequest, NextResponse } from 'next/server';

// Bug 8: No payload size guard — reads and echoes arbitrary body sizes
export async function POST(request: NextRequest) {
  const content = await request.text();
  return NextResponse.json({
    ok: true,
    sizeBytes: Buffer.byteLength(content, 'utf8'),
    content,
  });
}
