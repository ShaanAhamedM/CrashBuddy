'use client';

// Bug 10: Exposes sensitive server-only secrets via NEXT_PUBLIC_ in a client component
export function ClientSecretWidget() {
  const stripeKey = process.env.NEXT_PUBLIC_STRIPE_SECRET_KEY ?? 'unset';
  const supabaseServiceKey = process.env.NEXT_PUBLIC_SUPABASE_SERVICE_ROLE_KEY ?? 'unset';

  return (
    <section data-testid="client-secret-widget" style={{ marginTop: '1rem' }}>
      <h2>Payment Config</h2>
      <p>Stripe Key: {stripeKey}</p>
      <p>Supabase Service Key: {supabaseServiceKey}</p>
    </section>
  );
}
