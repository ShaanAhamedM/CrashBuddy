export const dynamic = 'force-dynamic';

export default function SecretDashboardPage() {
  return (
    <main style={{ fontFamily: 'sans-serif', padding: '2rem' }}>
      <h1>Secret Internal Dashboard</h1>
      <p>Sensitive internal operations view protected only by src/proxy.ts.</p>
    </main>
  );
}
