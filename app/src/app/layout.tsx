import type { Metadata, Viewport } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import "./globals.css";
import { ServiceWorkerRegistration } from "@/components/service-worker-registration";
import { AppSessionProvider } from "@/components/session-provider";
import { AnnouncerProvider } from "@/components/ui/announcer";
import { AppShell } from "@/components/shell/app-shell";
import { pricingShellProps } from "@/components/shell/nav";
import { siteLinkPreview } from "@/lib/linkPreview";

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

export const metadata: Metadata = {
  // What a link to any page shows in a text, email or chat: each page's own
  // title and description, and the picture app/opengraph-image.png.
  ...siteLinkPreview(),
  title: "Vibe Socials | Multi-Platform Social Media Management",
  description: "Upload once, post everywhere. Publish and schedule one photo or video to all your social media accounts at once.",
  // iPhone ignores most of the manifest: these make "Add to Home Screen" open
  // full screen under the app's name.
  appleWebApp: {
    capable: true,
    title: "Vibe Socials",
    statusBarStyle: "default",
  },
};

// The browser bar matches the page background (--background in globals.css,
// light and dark) so the site looks as before for people who never install.
// The manifest's own theme colour only colours the installed app.
export const viewport: Viewport = {
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#ffffff" },
    { media: "(prefers-color-scheme: dark)", color: "#0b0f19" },
  ],
};

// Applies the saved theme override before first paint to avoid a flash. Mirrors
// the logic in components/shell/theme-toggle.tsx: "dark"/"light" force a theme,
// anything else (incl. "system") defers to the prefers-color-scheme rules.
const themeBootScript = `(function(){try{var t=localStorage.getItem('theme');var d=document.documentElement;d.classList.remove('dark','light');if(t==='dark'){d.classList.add('dark');}else if(t==='light'){d.classList.add('light');}}catch(e){}})();`;

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en" suppressHydrationWarning>
      <body
        className={`${geistSans.variable} ${geistMono.variable} antialiased`}
      >
        <script dangerouslySetInnerHTML={{ __html: themeBootScript }} />
        <ServiceWorkerRegistration />
        {/* R30 PP2: the page's one announcer, around the shell and the /c, /u and /v pages.
            R96-K: its region stays outside the app's content root (AppShell's
            data-app-root), which an open Dialog makes inert (dialog.tsx openLayers). */}
        <AnnouncerProvider>
          <AppSessionProvider>
            {/* 23: no prop at all until payments are configured. */}
            <AppShell {...pricingShellProps()}>{children}</AppShell>
          </AppSessionProvider>
        </AnnouncerProvider>
      </body>
    </html>
  );
}
