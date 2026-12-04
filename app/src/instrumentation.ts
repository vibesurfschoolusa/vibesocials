import type { Instrumentation } from "next";

import { installConsoleCut } from "@/lib/consoleCut";
import { SENTRY_DATA_COLLECTION, redactForSentry } from "@/lib/sentryRedaction";

// Health track H1 — server/edge Sentry init (Next.js instrumentation hook,
// stable since Next 15; see https://nextjs.org/docs/app/guides/instrumentation).
//
// THE OVERRIDING CONSTRAINT: with no DSN env, `register()` returns before
// touching `@sentry/nextjs` at all, and `onRequestError` below early-returns
// before calling into Sentry. Sentry is a real dependency (so imports here
// are cheap/side-effect-free — see the package's own docs), but nothing it
// exports is ever CALLED unless a DSN is configured.

/** Prefer the server-only `SENTRY_DSN`; fall back to `NEXT_PUBLIC_SENTRY_DSN`
 *  so a deployment that only sets the public var (one DSN for client+server)
 *  still gets server/edge capture. Same fallback order as
 *  `lib/logger.ts`'s `isSentryEnabled()`. */
function resolveDsn(): string | undefined {
  return process.env.SENTRY_DSN || process.env.NEXT_PUBLIC_SENTRY_DSN;
}

/** Runs once when a new server instance starts, for BOTH the Node.js and
 *  edge runtimes (Next calls `register()` in both). */
export async function register(): Promise<void> {
  const server = process.env.NEXT_RUNTIME === "nodejs" || process.env.NEXT_RUNTIME === "edge";
  const dsn = resolveDsn();

  if (dsn && server) {
    const Sentry = await import("@sentry/nextjs");
    Sentry.init({
      dsn,
      tracesSampleRate: 0.1,
      enabled: true,
      // R44: no cookies, request headers, user, bodies or query values are
      // collected. `sendDefaultPii: false` did not stop them: with SDK 10.78 it
      // keeps the Cookie header, the parsed cookies and every request header
      // but the IP ones, so the session JWT rode along on every server event.
      dataCollection: SENTRY_DATA_COLLECTION,
      // One rule for everything that leaves the process (lib/sentryRedaction.ts):
      // outgoing upload URLs (capability URLs) lose their query and path, and
      // every string loses its link token (/c/, /u/, /v/, /join/, their API
      // routes, fragments, callbackUrl and the router-state tree).
      beforeBreadcrumb: redactForSentry,
      beforeSendSpan: redactForSentry,
      beforeSend: redactForSentry,
      beforeSendTransaction: redactForSentry,
    });
  }

  // R70 review M1: a stored file's address ends in the customer's file name, and
  // about 400 direct console calls (some print a provider's raw reply) write to
  // the Vercel log without the logger. The cut is made once, on the console
  // itself, with or without Sentry. It comes AFTER Sentry.init on purpose: Sentry
  // wraps the console too, and a wrapper installed last runs first, so Sentry's
  // console breadcrumbs get the cut arguments (beforeBreadcrumb cuts them as well).
  if (server) installConsoleCut(console);
}

/** Server-side error hook for Route Handlers, Server Components, Server
 *  Actions, and proxy/middleware errors — see
 *  https://nextjs.org/docs/app/api-reference/file-conventions/instrumentation#onrequesterror */
export const onRequestError: Instrumentation.onRequestError = async (error, request, context) => {
  await tellOperator(error, request);
  if (!resolveDsn()) {
    return;
  }
  const Sentry = await import("@sentry/nextjs");
  Sentry.captureRequestError(error, request, context);
};

/**
 * R82-OP: Sentry has no DSN in production, so a crashing page (/reports, 15-16
 * Nov, 19 hours) reached nobody. The operator is emailed (at most hourly): the
 * method, the path without its query, and what the error is. Never the
 * headers or the body. Node only: the notice sends through Resend. Never throws.
 * Next awaits this hook before the failed request is answered (base-server.js
 * instrumentationOnRequestError) and does not promise after() in its scope, so
 * the notice is the quick one: a short database claim (one email an hour for
 * the whole service while the database answers), at most 1 s in all.
 */
async function tellOperator(error: unknown, request: { path: string; method: string }): Promise<void> {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  try {
    const { notifyOperator } = await import("@/server/notifications/operatorNotice");
    const { truncateGraphemesAtWord } = await import("@/lib/truncate");
    const path = request.path.split(/[?#]/, 1)[0];
    await notifyOperator("server-error", `A server error on ${request.method} ${path}`, [
      `Route: ${request.method} ${path}`,
      `Error: ${describeError(error, truncateGraphemesAtWord)}`,
      "Open the Vercel logs for this route around this time.",
    ], { quick: true });
  } catch {
    // The notice is best-effort; the error itself is already in the Vercel log.
  }
}

/**
 * What the operator reads about an error: its name, Next's digest, a Prisma
 * error's code (P2002...) and only the first line of its message, with
 * anything from "invocation" on dropped and cut to 120 characters. A Prisma
 * error's message goes on to print the query's arguments, captions included.
 */
function describeError(error: unknown, cut: (text: string, max: number) => string): string {
  const fields = (typeof error === "object" && error !== null ? error : {}) as {
    name?: unknown;
    message?: unknown;
    digest?: unknown;
    code?: unknown;
  };
  const name = typeof fields.name === "string" ? fields.name : "Error";
  const raw = typeof fields.message === "string" ? fields.message : typeof error === "string" ? error : "";
  const firstLine = raw.split(/\r?\n/).find((line) => line.trim() !== "") ?? "";
  // Prisma's "Invalid `prisma.x.y()` invocation:" is followed by the query's arguments.
  const message = cut(firstLine.split(/invocation/i)[0].trim(), 120);
  const parts = [name];
  if (typeof fields.code === "string" && /^P\d{4}$/.test(fields.code)) parts.push(`code ${fields.code}`);
  if (typeof fields.digest === "string") parts.push(`digest ${fields.digest}`);
  return message ? `${parts.join(", ")}: ${message}` : parts.join(", ");
}
