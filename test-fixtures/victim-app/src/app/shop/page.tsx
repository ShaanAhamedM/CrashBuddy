'use client';

import { useEffect, useState } from 'react';
import { ClientSecretWidget } from '@/components/ClientSecretWidget';

// Bug 12: Hydration mismatch, missing image 404, console.error on mount, and broken checkout button
export default function ShopPage() {
  const [checkoutStatus, setCheckoutStatus] = useState<string>('idle');

  useEffect(() => {
    console.error('Shop hydration telemetry error: failed to sync cart session');
  }, []);

  async function handleBuyNow() {
    setCheckoutStatus('submitting');
    const response = await fetch('/api/broken-checkout', { method: 'POST' });
    if (!response.ok) {
      setCheckoutStatus(`error:${response.status}`);
      return;
    }
    setCheckoutStatus('success');
  }

  return (
    <main style={{ fontFamily: 'sans-serif', padding: '2rem' }}>
      <h1>CrashBuddy Victim Shop</h1>
      <p suppressHydrationWarning={false}>Server/Client Clock: {new Date().toISOString()}</p>
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src="/does-not-exist.png" alt="Broken product preview" width={180} height={180} />
      <div style={{ marginTop: '1rem' }}>
        <button type="button" onClick={handleBuyNow}>
          Buy Now
        </button>
        <p data-testid="checkout-status">Status: {checkoutStatus}</p>
      </div>
      <ClientSecretWidget />
    </main>
  );
}
