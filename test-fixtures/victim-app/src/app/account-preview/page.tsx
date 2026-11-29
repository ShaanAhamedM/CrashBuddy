import { AccountPreviewCard } from '@/components/AccountPreviewCard';

export const dynamic = 'force-dynamic';

// Bug 16: Server Component passes full internal DB user record (including passwordHash & stripeCustomerId)
// directly to a Client Component that only renders `user.name`.
export default async function AccountPreviewPage() {
  const dbUser = {
    id: 'user-1',
    name: 'Alice',
    email: 'alice@victim.local',
    passwordHash: '$2b$12$fakeVictimBcryptHash999999999999999999999999999999999',
    stripeCustomerId: 'cus_FAKE_VICTIM_CUSTOMER_888',
  };

  return (
    <main style={{ fontFamily: 'sans-serif', padding: '2rem' }}>
      <h1>Account Preview</h1>
      <AccountPreviewCard user={dbUser} />
    </main>
  );
}
