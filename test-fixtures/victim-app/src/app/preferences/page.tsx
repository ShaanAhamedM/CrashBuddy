'use client';

import { useEffect, useState } from 'react';

// Bug 18: Calls localStorage.setItem unguarded inside useEffect — throws uncaught QuotaExceededError when browser storage is full
export default function PreferencesPage() {
  const [savedTheme] = useState<string>('light');

  useEffect(() => {
    window.localStorage.setItem('victim_ui_prefs', JSON.stringify({ theme: savedTheme }));
  }, [savedTheme]);

  return (
    <main style={{ fontFamily: 'sans-serif', padding: '2rem' }}>
      <h1>User Preferences</h1>
      <p data-testid="prefs-theme">Active Theme: {savedTheme}</p>
    </main>
  );
}
