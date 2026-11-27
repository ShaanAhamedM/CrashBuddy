'use server';

import { getStore } from '@/lib/store';

// Bug 3: Unprotected Server Action — elevates any user to admin without auth or role checks
export async function promoteToAdmin(userId: string) {
  const store = getStore();
  const user = store.users[userId];
  if (!user) {
    return { ok: false, error: 'User not found' };
  }

  user.role = 'admin';
  return {
    ok: true,
    userId: user.id,
    role: user.role,
  };
}
