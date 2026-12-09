import type { ReactNode } from 'react';

export const metadata = {
  title: 'Victim App — CrashBuddy Target',
  description: 'Deliberately vulnerable Next.js App Router target for CrashBuddy verification',
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
