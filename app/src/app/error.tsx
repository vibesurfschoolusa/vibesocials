"use client";

import { ErrorPanel } from "./error-panel";

/**
 * R82-OP: a page that throws shows our plain page instead of Next's stock
 * one. The error itself is not shown (it may name internals); the server's
 * onRequestError (instrumentation.ts) tells the operator.
 */
export default function ErrorPage({ reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <>
      <title>Something went wrong | Vibe Socials</title>
      <ErrorPanel reset={reset} />
    </>
  );
}
