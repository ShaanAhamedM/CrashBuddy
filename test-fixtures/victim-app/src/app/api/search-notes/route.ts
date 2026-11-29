import { NextRequest, NextResponse } from 'next/server';

function measureDepthAndCheckNullBytes(root: unknown): number {
  const stack: Array<{ readonly value: unknown; readonly depth: number }> = [
    { value: root, depth: 1 },
  ];
  let maxDepth = 1;

  while (stack.length > 0) {
    const current = stack.pop();
    if (current === undefined) {
      continue;
    }
    if (current.depth > maxDepth) {
      maxDepth = current.depth;
    }
    if (current.depth > 100) {
      throw new Error('Maximum filter nesting depth exceeded (depth > 100)');
    }

    if (typeof current.value === 'string') {
      if (current.value.includes('\u0000')) {
        throw new Error('Invalid UTF-8 byte sequence 0x00 in search query parameter');
      }
      continue;
    }

    if (Array.isArray(current.value)) {
      for (const item of current.value) {
        stack.push({ value: item, depth: current.depth + 1 });
      }
    } else if (typeof current.value === 'object' && current.value !== null) {
      for (const entry of Object.values(current.value)) {
        stack.push({ value: entry, depth: current.depth + 1 });
      }
    }
  }

  return maxDepth;
}

// Bug 17: Throws unhandled HTTP 500 when request JSON contains null bytes (\u0000) or nesting depth > 100
export async function POST(request: NextRequest) {
  let payload: unknown;
  try {
    payload = await request.json();
  } catch (syntaxErr: unknown) {
    if (syntaxErr instanceof SyntaxError) {
      return NextResponse.json({ error: 'Invalid JSON request body' }, { status: 400 });
    }
    throw syntaxErr;
  }

  const maxDepth = measureDepthAndCheckNullBytes(payload);
  return NextResponse.json({
    ok: true,
    maxDepth,
    matches: [],
  });
}
