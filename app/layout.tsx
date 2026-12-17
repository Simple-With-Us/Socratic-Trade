import "./globals.css";
import type { Metadata, Viewport } from "next";
import { lato } from "./fonts/lato";
import { ThemeProvider, themeInitScript } from "./ui/theme";
import { ThemedToaster } from "./ui/toaster";
import { GlobalErrorToasts } from "./ui/global-error-toasts";
import { pwaUnregisterScript } from "@/lib/pwa-unregister";
import { resolvePublicRumConfig } from "@/lib/datadog-env";
import { DatadogRumBoot } from "./ui/datadog-rum-boot";

// This layout does not read headers() and does not force dynamic rendering.
// The theme and PWA scripts below are constant, so the nonce policy allows them
// by sha256 (LAYOUT_SCRIPT_HASHES).  /welcome, /privacy-policy, and
// /terms-and-conditions keep hourly ISR.  Their full inline-script hashes are
// stamped into the middleware bundle from that build's HTML.  See
// docs/rollouts/2026-11-10-st-2789-nonce-csp.md.

export const metadata: Metadata = {
  metadataBase: new URL(process.env.NEXT_PUBLIC_SITE_URL || "https://socratictrade.com"),
  title: {
    default: "Socratic Trade",
    template: "%s · Socratic Trade"
  },
  description:
    "Socratic Trade is an autonomous market-reasoning system that forms theses, acts within delegated authority, shows its evidence and dissent, and learns from outcomes.  Not investment advice.",
  applicationName: "Socratic Trade",
  // PWA retired: no web-app manifest and no standalone Add-to-Home-Screen.
  appleWebApp: false,
  icons: {
    icon: [
      { url: "/icons/icon-32.png", sizes: "32x32", type: "image/png" },
      { url: "/icon.png", type: "image/png", sizes: "1024x1024" },
      { url: "/icons/icon-192.png", sizes: "192x192", type: "image/png" },
      { url: "/icons/icon-512.png", sizes: "512x512", type: "image/png" }
    ],
    apple: [{ url: "/icons/apple-touch-icon-180.png", sizes: "180x180", type: "image/png" }]
  },
  keywords: [
    "AI trading agent",
    "autonomous trading software",
    "algorithmic trading system",
    "market reasoning tool",
    "trading decision journal"
  ],
  alternates: { canonical: "/" },
  openGraph: {
    type: "website",
    siteName: "Socratic Trade",
    url: "/",
    title: "Socratic Trade",
    description:
      "Autonomous market reasoning with visible theses, evidence, dissent, actions, and outcome learning.\u00A0 Not investment advice.",
    // summary_large_image needs an actual image — without one every link share
    // rendered blank (report 2026-12-16 §6.2). Derived from public/icon.png.
    images: [{ url: "/og-image.png", width: 1200, height: 630, alt: "Socratic Trade" }]
  },
  twitter: {
    card: "summary_large_image",
    title: "Socratic Trade",
    description: "Autonomous market reasoning with visible decisions and outcome learning.\u00A0 Not investment advice.",
    images: ["/og-image.png"]
  },
  // Default = NOINDEX. Only allow indexing when explicitly opted in (the app is private by default).
  robots:
    process.env.NEXT_PUBLIC_ALLOW_INDEXING === "true"
      ? { index: true, follow: true }
      : { index: false, follow: false, nocache: true }
};

// viewport-fit=cover lets the page extend under the notch/home indicator; the
// safe-area-inset padding in globals.css then keeps content clear of them.
export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
  themeColor: "#ffffff"
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  // lato.variable puts --font-lato on <html>, so both globals.css (--font-sans) and console.css
  // (--con-font-lato) can resolve it — the console mounts deep inside <body>, not here.
  // Theme bootstrap and the PWA kill-switch are the only inline scripts in this layout.
  // They are allowed by sha256, not by a per-request nonce, so this shell can stay static.
  // Sentry and Datadog ship inside the Next bundle.  On dynamic routes Next nonces those
  // scripts from the request CSP.  Cloudflare Web Analytics is not in this repo; an
  // edge-injected beacon cannot receive a nonce or one of these hashes.
  return (
    <html lang="en" className={lato.variable} suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: themeInitScript }} />
        <script dangerouslySetInnerHTML={{ __html: pwaUnregisterScript }} />
      </head>
      <body>
        <ThemeProvider>
          {children}
          <DatadogRumBoot config={resolvePublicRumConfig()} />
          <GlobalErrorToasts />
          <ThemedToaster />
        </ThemeProvider>
      </body>
    </html>
  );
}
