import { NextResponse } from 'next/server';
import { getStore } from '@/lib/store';

const MAX_RETAINED_SNAPSHOTS = 360;
const CHUNK_HEX_SIZE = 524_288; // ~512 KB unique V8 heap string per retained snapshot

// Bug 14: Retains generated report snapshots in global memory + runs a blocking sync CPU loop that freezes the event loop under concurrency
export async function GET() {
  const store = getStore();
  const seq = store.reportSnapshots.length + 1;

  if (store.reportSnapshots.length < MAX_RETAINED_SNAPSHOTS) {
    const marker = `rep-${seq}-${Date.now()}:`;
    const retainedPayload = `${marker}${'a'.repeat(CHUNK_HEX_SIZE - marker.length)}`;
    // Force V8 to materialize flat heap storage for the retained entry instead of lazy sliced cons-strings.
    const materialized = Buffer.from(retainedPayload, 'utf8').toString('utf8');
    store.reportSnapshots.push(materialized);
  }

  let blockedMs = 0;
  const now = Date.now();
  if (now - store.lastHeavyReportAt >= 30) {
    const spinStart = performance.now();
    while (performance.now() - spinStart < 225) {
      // Intentional synchronous CPU spin simulating blocking report aggregation
    }
    blockedMs = Math.round(performance.now() - spinStart);
    store.lastHeavyReportAt = Date.now();
  }

  return NextResponse.json({
    ok: true,
    retainedSnapshots: store.reportSnapshots.length,
    blockedMs,
  });
}
