// next.config.ts
import type { NextConfig } from "next";

// Security headers for the web build.
//
// The Capacitor Android app loads the local bundle straight from the
// device, so these headers do not gate the app itself - they protect the
// hosted web build. Nothing here blocks the origins the app talks to:
// Supabase (API + realtime), Flutterwave checkout, Cloudinary, Google
// sign-in and Gemini are all allowed. frame-ancestors is 'self' only:
// the app's own WebView is a top-level load, not a frame, so it is not
// blocked, and no other site can frame the checkout page.
//
// Note: this repo builds with `output: 'export'`, so there is no Next
// server at runtime. These headers apply when the export is served by a
// host that honours next.config headers (for example Vercel). A plain
// static file host ignores them - if the export is served that way, set
// the same headers on the host instead.
const csp = [
  "default-src 'self'",
  // Next.js ships inline scripts in the static export, and the
  // Flutterwave Inline checkout loads from its own host.
  "script-src 'self' 'unsafe-inline' 'unsafe-eval' https://checkout.flutterwave.com",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https://res.cloudinary.com https://*.supabase.co https://lh3.googleusercontent.com",
  "media-src 'self' blob: data: https://res.cloudinary.com https://*.supabase.co",
  "font-src 'self' data:",
  "connect-src 'self' https://*.supabase.co wss://*.supabase.co https://checkout.flutterwave.com https://api.flutterwave.com https://api.cloudinary.com https://accounts.google.com https://*.googleapis.com https://generativelanguage.googleapis.com",
  // Flutterwave opens its checkout in a frame over the page.
  "frame-src https://checkout.flutterwave.com",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'self'",
  "worker-src 'self' blob:",
].join('; ');

const securityHeaders = [
  { key: 'Content-Security-Policy', value: csp },
  { key: 'Strict-Transport-Security', value: 'max-age=63072000; includeSubDomains; preload' },
  { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
  { key: 'X-Content-Type-Options', value: 'nosniff' },
];

const nextConfig: NextConfig = {
  output: 'export',
  images: {
    unoptimized: true, // Required for static exports
  },
  async headers() {
    return [
      {
        source: '/:path*',
        headers: securityHeaders,
      },
    ];
  },
  /* config options here */
};

export default nextConfig;
