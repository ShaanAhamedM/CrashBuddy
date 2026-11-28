import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { NextRequest, NextResponse } from 'next/server';

// Bug 8: No payload size guard — reads and echoes arbitrary body sizes
// Bug 13: Writes upload metadata directly to `./uploads/` instead of os.tmpdir() or object storage (fails with EROFS on serverless platforms)
export async function POST(request: NextRequest) {
  const content = await request.text();
  const sizeBytes = Buffer.byteLength(content, 'utf8');
  const uploadsDir = join(process.cwd(), 'uploads');
  mkdirSync(uploadsDir, { recursive: true });
  writeFileSync(
    join(uploadsDir, 'last-upload.json'),
    JSON.stringify({ sizeBytes, uploadedAt: new Date().toISOString() }),
    'utf8',
  );
  return NextResponse.json({
    ok: true,
    sizeBytes,
    content,
  });
}
