// src/app/layout.tsx
import type { Metadata } from "next";
import AppProviders from "./providers";
import { NetworkListener } from "@/shared/Modal/NetworkListener";
import { AppShell } from "@/shared/Navigation/AppShell";
import { StatusBarManager } from "@/shared/StatusBarManager";
import { HardwareBackButton } from "@/shared/HardwareBackButton";
import { PageTransition } from "@/shared/PageTransition";
import { GlobalToastHost } from "@/shared/Toast/Toast";

import "./globals.css";
import type { Viewport } from "next";

// NOTE: no static CapacitorUpdater import here. The updater SDK is loaded on
// demand in AppShell (dynamic import) so it stays out of the first chunk;
// a static import here used to pull it into the initial load. Capgo still
// gets its ready signal from AppShell after mount.

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  maximumScale: 1,
  userScalable: false,
  viewportFit: "cover",
};

export const metadata: Metadata = {
  title: "Vendi",
  description: "Secure multi-campus trading platform",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <link rel="preload" href="/fonts/PlusJakartaSans-Regular.ttf" as="font" type="font/ttf" crossOrigin="anonymous" />
        <link rel="preload" href="/fonts/PlusJakartaSans-SemiBold.ttf" as="font" type="font/ttf" crossOrigin="anonymous" />
        {/* Cold-start splash logo: preload so it paints with the first frame, not after. */}
        <link rel="preload" href="/logo.png" as="image" />
      </head>
      {/* antialiased makes the font incredibly smooth on all devices */}
      <body className="font-sans antialiased">
        <HardwareBackButton />
        <StatusBarManager />
        <NetworkListener />
        <AppProviders>
          {/* We wrap the entire application in the AppShell here */}
          <AppShell>
            <PageTransition>{children}</PageTransition>
          </AppShell>
        </AppProviders>
        {/* One toast host for the whole app. It portals to <body>, so it stays pinned to the
            bottom of the screen and survives route changes (e.g. toast, then navigate). */}
        <GlobalToastHost />
      </body>
    </html>
  );
}
