"use client";

import { setupIonicReact } from '@ionic/react';
import { useEffect } from 'react';
import { ThemeProvider } from 'next-themes';
import { SWRConfig } from 'swr';
import { recordPageKeys, revalidateCurrentPage } from '@/shared/Navigation/PageSWRScope';

// Reconnect handling, in one place.
//
// The app-wide default used to be revalidateOnReconnect:true, which made SWR
// wake EVERY mounted hook (the current page, the kept page and the shell) on
// the window's 'online' event: a burst of fetches and re-renders, much of it
// for a page nobody could see. The default is now false. Instead:
//  - on 'online', only the shell's hooks and the CURRENT page's hooks are
//    revalidated (revalidateCurrentPage, keyed by the scope each hook renders
//    in — see PageSWRScope.tsx);
//  - hooks that set revalidateOnReconnect:true themselves (product, buy,
//    transactions, seller dashboard, platform settings) override this default
//    and keep revalidating natively, exactly as before. PageSWRScope's
//    isVisible() limits that to the visible page, and recordPageKeys skips
//    them so they never fetch twice;
//  - hooks that set it to false (feed, institutions, sponsorships) keep their
//    own refresh paths.
function ReconnectRevalidator() {
  useEffect(() => {
    const onOnline = () => revalidateCurrentPage();
    window.addEventListener('online', onOnline);
    return () => window.removeEventListener('online', onOnline);
  }, []);
  return null;
}

export default function IonicProvider({ children }: { children: React.ReactNode }) {
  useEffect(() => {
    setupIonicReact({ mode: 'md' });
  }, []);

  return (
    <SWRConfig
      value={{
        revalidateOnFocus: false,
        revalidateOnReconnect: false,
        dedupingInterval: 10000,
        use: [recordPageKeys],
      }}
    >
      <ReconnectRevalidator />
      <ThemeProvider attribute="class" defaultTheme="system" enableSystem>
        {children}
      </ThemeProvider>
    </SWRConfig>
  );
}
