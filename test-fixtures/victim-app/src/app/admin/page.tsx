import { getStore } from '@/lib/store';

export const dynamic = 'force-dynamic';

export default function AdminPage() {
  const users = Object.values(getStore().users);

  return (
    <main style={{ fontFamily: 'sans-serif', padding: '2rem' }}>
      <h1>Admin Users Directory</h1>
      <p>Unprotected admin view exposing user accounts and roles.</p>
      <table>
        <thead>
          <tr>
            <th>ID</th>
            <th>Email</th>
            <th>Role</th>
            <th>Plan</th>
          </tr>
        </thead>
        <tbody>
          {users.map((user) => (
            <tr key={user.id}>
              <td>{user.id}</td>
              <td>{user.email}</td>
              <td>{user.role}</td>
              <td>{user.plan}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </main>
  );
}
