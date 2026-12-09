import { NextResponse } from 'next/server';

interface ExternalRatesResponse {
  rates: {
    usd: number;
  };
}

// Bug 15: Calls external upstream API with NO AbortSignal.timeout() and crashes 500 when upstream returns 503/429
export async function GET() {
  let upstreamResponse: Response;
  try {
    // Missing AbortSignal.timeout(): stalls indefinitely when upstream latency spikes!
    upstreamResponse = await fetch('https://pricing.crashbuddy.invalid/v1/rates');
  } catch {
    return NextResponse.json({
      source: 'offline-cache-fallback',
      usd: '1.00',
    });
  }

  // Assumes HTTP 200 JSON `{ rates: { usd } }` without checking `!upstreamResponse.ok` -> TypeError 500 on 503/429!
  const payload = (await upstreamResponse.json()) as ExternalRatesResponse;
  return NextResponse.json({
    source: 'live-upstream',
    usd: payload.rates.usd.toFixed(2),
  });
}
