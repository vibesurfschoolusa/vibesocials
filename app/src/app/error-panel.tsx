import Link from "next/link";
import { TriangleAlert } from "lucide-react";

import { buttonVariants } from "@/components/ui/buttonVariants";
import { SUPPORT_EMAIL } from "@/lib/siteInfo";

/**
 * R82-OP: what app/error.tsx and app/global-error.tsx show, drawn like the 404
 * (not-found.tsx). It imports nothing that reads the session or the database,
 * so it still renders when they are what failed. No <main>: signed in, the app
 * shell around error.tsx supplies it.
 */
export function ErrorPanel({ reset }: { reset: () => void }) {
  return (
    <div className="mx-auto max-w-6xl px-4 py-16 md:px-6 lg:px-8">
      <div className="flex flex-col items-center justify-center gap-3 rounded-[calc(var(--radius)+0.125rem)] border border-dashed border-border px-6 py-12 text-center">
        <div
          aria-hidden
          className="flex h-12 w-12 items-center justify-center rounded-full bg-muted text-muted-foreground [&_svg]:h-6 [&_svg]:w-6"
        >
          <TriangleAlert />
        </div>
        <div className="flex flex-col gap-1">
          <h1 className="text-base font-semibold text-foreground">Something went wrong</h1>
          <p className="mx-auto max-w-sm text-sm text-muted-foreground">
            Something went wrong on our side. Try again in a minute. If it keeps happening, write to{" "}
            <a href={`mailto:${SUPPORT_EMAIL}`} className="underline underline-offset-2">
              {SUPPORT_EMAIL}
            </a>
            .
          </p>
        </div>
        <div className="mt-1 flex flex-wrap items-center justify-center gap-2">
          <button type="button" onClick={() => reset()} className={buttonVariants({ variant: "primary" })}>
            Try again
          </button>
          <Link href="/" className={buttonVariants({ variant: "secondary" })}>
            Go to Vibe Socials
          </Link>
        </div>
      </div>
    </div>
  );
}
