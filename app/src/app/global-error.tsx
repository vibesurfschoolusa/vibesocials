"use client";

import "./globals.css";

import { ErrorPanel } from "./error-panel";

/**
 * R82-OP: when the root layout itself fails, this replaces it, so it brings its
 * own html and body and the site's styles (light and dark follow the system,
 * as on the public pages before the theme script runs).
 */
export default function GlobalError({ reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <html lang="en">
      <body className="bg-background text-foreground antialiased">
        <title>Something went wrong | Vibe Socials</title>
        <ErrorPanel reset={reset} />
      </body>
    </html>
  );
}
