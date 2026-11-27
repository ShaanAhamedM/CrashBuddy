import type { ReactNode } from 'react';

export const metadata = {
  title: 'Victim App — CrashTest Target',
  description: 'Deliberately vulnerable Next.js App Router target for CrashTest verification',
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
