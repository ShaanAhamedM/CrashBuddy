import { NextRequest, NextResponse } from 'next/server';

// Bug 9: Fail-open proxy bypass — blindly trusts spoofable x-internal-bypass header
export function proxy(request: NextRequest) {
  if (request.headers.get('x-internal-bypass') === 'true') {
    return NextResponse.next();
  }

  const sessionCookie = request.cookies.get('session')?.value;
  if (sessionCookie !== 'valid-admin-session') {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  return NextResponse.next();
}

export const config = {
  matcher: ['/secret-dashboard', '/secret-dashboard/:path*'],
};
