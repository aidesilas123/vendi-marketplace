"use client";
// src/shared/Modal/NetworkListener.tsx

import { useState, useEffect } from 'react';
import dynamic from 'next/dynamic';

// Cold-start: the modal only renders when offline, so it (and Modal +
// Button) loads on demand instead of blocking the initial parse. When
// online it renders nothing either way; when offline the chunk loads from
// local assets, so it still appears even with no connection.
const NetworkModal = dynamic(() => import('./NetworkModal').then((m) => m.NetworkModal), { ssr: false, loading: () => null });

export function NetworkListener() {
  const [isOffline, setIsOffline] = useState(false);
  // Dismissed for the current offline episode only: closing the modal never
  // means "ignore offline forever". It resets on reconnect and on every new
  // offline episode, so the modal reappears next time the connection drops.
  const [dismissed, setDismissed] = useState(false);

  useEffect(() => {
    setIsOffline(!navigator.onLine);

    const handleOffline = () => {
      setIsOffline(true);
      setDismissed(false);
    };
    const handleOnline = () => {
      setIsOffline(false);
      setDismissed(false);
    };

    window.addEventListener('offline', handleOffline);
    window.addEventListener('online', handleOnline);

    return () => {
      window.removeEventListener('offline', handleOffline);
      window.removeEventListener('online', handleOnline);
    };
  }, []);

  const handleRetry = async () => {
    try {
      // Probe the app's own backend, not '/': in the Capacitor app '/' is the
      // local asset server, which answers even with no internet — so the old
      // HEAD '/' check always "succeeded" while offline and the modal closed
      // on a lie. no-cors: any resolution proves the network path works;
      // rejection (or the 5s timeout) proves it doesn't. Supabase itself
      // being down also keeps the modal up, which is correct — the app can't
      // work without its backend either way.
      const base = process.env.NEXT_PUBLIC_SUPABASE_URL;
      if (!base) throw new Error('no backend configured');
      await fetch(`${base}/auth/v1/health`, {
        method: 'GET',
        mode: 'no-cors',
        cache: 'no-store',
        signal: AbortSignal.timeout(5000),
      });
      setIsOffline(false);
      setDismissed(false);
    } catch (error) {
      setIsOffline(true);
    }
  };

  return <NetworkModal isOpen={isOffline && !dismissed} onRetry={handleRetry} onDismiss={() => setDismissed(true)} />;
}