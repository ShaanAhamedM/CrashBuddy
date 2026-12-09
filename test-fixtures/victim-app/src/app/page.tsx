import Link from 'next/link';

export default function HomePage() {
  return (
    <main style={{ fontFamily: 'sans-serif', padding: '2rem' }}>
      <h1>CrashBuddy Victim App</h1>
      <p>Deliberately vulnerable Next.js fixture app for testing CrashBuddy.</p>
      <ul>
        <li>
          <Link href="/shop">Shop</Link>
        </li>
        <li>
          <Link href="/admin">Admin Panel</Link>
        </li>
        <li>
          <Link href="/secret-dashboard">Secret Dashboard</Link>
        </li>
      </ul>
    </main>
  );
}
