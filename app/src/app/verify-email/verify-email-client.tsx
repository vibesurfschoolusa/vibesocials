"use client";

import { useRef, useState, type Ref } from "react";
import Link from "next/link";

import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader } from "@/components/ui/card";
import { Spinner } from "@/components/ui/spinner";
import { useRetryFocus } from "@/lib/useRetryFocus";

import { attemptVerify, readAccountState, resendVerificationEmail, verifyView, type VerifyView } from "./verifyOutcome";

function CardShell({
  title,
  description,
  headingRef,
  children,
}: {
  title: string;
  description?: string;
  headingRef?: Ref<HTMLHeadingElement>;
  children: React.ReactNode;
}) {
  return (
    <Card>
      <CardHeader>
        <h1 ref={headingRef} className="text-2xl font-semibold leading-none tracking-tight text-foreground">{title}</h1>
        {description ? <CardDescription>{description}</CardDescription> : null}
      </CardHeader>
      <CardContent>{children}</CardContent>
    </Card>
  );
}

/**
 * Email-verification landing. The raw token arrives in the URL FRAGMENT
 * (`/verify-email#<token>`), never a query string — so it is never sent to the
 * server on navigation, logged in access logs, or leaked via the Referer header
 * (SEC-1). The fragment is only readable client-side, so it is pulled from
 * `window.location.hash` and POSTed in the request BODY.
 *
 * R109 bots L1: the POST waits for the person's press, as on the new-address
 * and undo pages: a mail scanner that opens the link (Safe Links) must not
 * verify the address, which also guards who becomes operator. Try again
 * repeats it only when the link was not used up (no network, server failure).
 * What the page says is decided in ./verifyOutcome.ts.
 */
export function VerifyEmailClient() {
  const [view, setView] = useState<VerifyView | null>(null);
  const [busy, setBusy] = useState(false);
  const [resend, setResend] = useState<{ sending: boolean; result: { ok: boolean; message: string } | null }>({
    sending: false,
    result: null,
  });
  // R43 pages-a L2: Try again swaps the whole card, so focus fell to the logo
  // link. It goes to the loading line while the link is checked, then to the
  // answer's heading, as on /c, /v and Join. The pressed Verify button stays,
  // busy, and keeps focus (components/ui/button.tsx).
  const statusRef = useRef<HTMLParagraphElement>(null);
  const resultHeadingRef = useRef<HTMLHeadingElement>(null);
  const pressed = useRetryFocus(busy, statusRef, [resultHeadingRef]);

  async function verify(retried = false) {
    pressed();
    setBusy(true);
    const { attempt, waitSeconds } = await attemptVerify(fetch, window.location.hash.slice(1));
    // Only a failure needs to know who is reading (lib comment in verifyOutcome.ts).
    const account = attempt === "ok" || attempt === "set_password" ? "unknown" : await readAccountState(fetch);
    setView(verifyView(attempt, account, { retried, waitSeconds }));
    setBusy(false);
  }

  async function handleResend() {
    setResend({ sending: true, result: null });
    const result = await resendVerificationEmail(fetch);
    setResend({ sending: false, result });
  }

  // While Try again runs, the loading card takes the answer's place, so the
  // same answer twice still mounts anew and its heading takes focus.
  return (
    <>
      <p ref={statusRef} role="status" className="sr-only">
        {busy ? "Verifying your email…" : ""}
      </p>
      {view && busy ? (
        <CardShell title="Verifying your email">
          <div className="flex justify-center py-4">
            <Spinner />
          </div>
        </CardShell>
      ) : view ? (
        <VerifyResult
          view={view}
          resend={resend}
          onResend={handleResend}
          onRetry={() => void verify(true)}
          headingRef={resultHeadingRef}
        />
      ) : (
        <CardShell title="Verify your email">
          <p className="text-sm text-muted-foreground">
            Press the button to verify this is your email address.
          </p>
          <Button className="mt-4" loading={busy} onClick={() => void verify()}>
            Verify my email
          </Button>
        </CardShell>
      )}
    </>
  );
}

/** The answer card; exported so its markup can be checked without a browser. */
export function VerifyResult({
  view,
  resend,
  onResend,
  onRetry,
  headingRef,
}: {
  view: VerifyView;
  resend: { sending: boolean; result: { ok: boolean; message: string } | null };
  onResend: () => void;
  onRetry: () => void;
  headingRef?: Ref<HTMLHeadingElement>;
}) {
  return (
    <CardShell title={view.title} headingRef={headingRef}>
      {view.verified ? (
        <Alert variant="success" className="mb-4">
          {view.message}
        </Alert>
      ) : (
        <p role="alert" className="text-sm text-muted-foreground">
          {view.message}
        </p>
      )}
      {/* R30 lead review: the success Alert announces itself (components/ui/announcer.tsx). */}
      {resend.result?.ok ? (
        <Alert variant="success" className="mt-4">
          {resend.result.message}
        </Alert>
      ) : null}
      {resend.result && !resend.result.ok ? (
        <Alert variant="danger" className="mt-4">
          {resend.result.message}
        </Alert>
      ) : null}
      <div className="mt-4 flex flex-wrap items-center gap-3">
        {view.offerRetry ? (
          <Button size="sm" onClick={onRetry}>
            Try again
          </Button>
        ) : null}
        {view.offerResend && !resend.result?.ok ? (
          <Button size="sm" loading={resend.sending} onClick={onResend}>
            Send a new link
          </Button>
        ) : null}
        <Link
          href={view.next.href}
          className="inline-block font-semibold text-primary outline-none hover:underline focus-visible:underline"
        >
          {view.next.label}
        </Link>
      </div>
    </CardShell>
  );
}
