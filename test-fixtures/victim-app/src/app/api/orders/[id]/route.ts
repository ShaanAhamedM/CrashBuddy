import { NextRequest, NextResponse } from 'next/server';
import { getStore } from '@/lib/store';

export const dynamic = 'force-dynamic';

// Bug 2: IDOR — checks that x-user-id exists, but never checks order.userId === requesterId
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const requesterId = request.headers.get('x-user-id');
  if (!requesterId) {
    return NextResponse.json({ error: 'Missing x-user-id header' }, { status: 401 });
  }

  const { id } = await params;
  const order = getStore().orders[id];
  if (!order) {
    return NextResponse.json({ error: 'Order not found' }, { status: 404 });
  }

  return NextResponse.json({
    requestedBy: requesterId,
    order,
  });
}
