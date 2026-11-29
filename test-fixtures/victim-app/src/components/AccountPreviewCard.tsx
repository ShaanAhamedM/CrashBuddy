'use client';

export interface AccountPreviewUserProp {
  readonly id: string;
  readonly name: string;
  readonly email: string;
  readonly passwordHash?: string;
  readonly stripeCustomerId?: string;
}

export function AccountPreviewCard({ user }: { readonly user: AccountPreviewUserProp }) {
  return (
    <section
      style={{
        border: '1px solid #d4d4d8',
        borderRadius: '8px',
        padding: '1rem',
        maxWidth: '420px',
      }}
    >
      <h2>Public Account Preview</h2>
      <p data-testid="preview-user-name">Display Name: {user.name}</p>
    </section>
  );
}
