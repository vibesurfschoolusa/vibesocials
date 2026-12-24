"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { Eye, EyeOff } from "lucide-react";

import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Spinner } from "@/components/ui/spinner";
import { signOutChecked } from "@/lib/signOutChecked";

import { resetFormProblem, signOutAfterReset, submitReset } from "./resetOutcome";

function CardShell({ title, description, children }: { title: string; description?: string; children: React.ReactNode }) {
  return (
    <Card>
      <CardHeader>
        <h1 className="text-2xl font-semibold leading-none tracking-tight text-foreground">
          {title}
        </h1>
        {description ? <CardDescription>{description}</CardDescription> : null}
      </CardHeader>
      <CardContent>{children}</CardContent>
    </Card>
  );
}

/**
 * A used, expired or missing link. R16-pages L3: when it follows a press of
 * Reset password the form and its focused button disappear, so the reason is
 * in an alert, which screen readers announce; arriving on a dead link it is the
 * page itself, with nothing to interrupt.
 */
export function DeadLinkCard({ afterSubmit }: { afterSubmit: boolean }) {
  const reason = "This password reset link is invalid or has expired.";
  return (
    <CardShell title="This link isn't valid" description={afterSubmit ? undefined : reason}>
      {afterSubmit ? (
        <Alert variant="danger" className="mb-4">
          {reason}
        </Alert>
      ) : null}
      <p className="text-sm text-muted-foreground">
        Request a new link to reset your password. If you asked for a link more than once, open the newest email.
      </p>
      <Link
        href="/forgot-password"
        className="mt-4 inline-block font-semibold text-primary outline-none hover:underline focus-visible:underline"
      >
        Request a new link
      </Link>
    </CardShell>
  );
}

/**
 * Choose-a-new-password form. The raw token arrives in the URL FRAGMENT
 * (`/reset-password#<token>`), never a query string — so it is never sent to
 * the server on navigation, logged in access logs, or leaked via the Referer
 * header (SEC-1). The fragment is only readable client-side, so it is pulled
 * from `window.location.hash` in an effect (the page itself prerenders with no
 * token) and POSTed in the request BODY.
 */
export function ResetPasswordForm() {
  const [token, setToken] = useState<string | null>(null);
  const [tokenReady, setTokenReady] = useState(false);
  // R15-new-customer L2: the server said the link is dead (used or expired).
  const [linkDead, setLinkDead] = useState(false);

  useEffect(() => {
    const fromHash = window.location.hash.slice(1);
    // eslint-disable-next-line react-hooks/set-state-in-effect -- reads the URL hash on mount (client-only); pre-existing pattern newly flagged by react-hooks 7.1 (required by eslint-config-next 16.4)
    setToken(fromHash.length > 0 ? fromHash : null);
    setTokenReady(true);
  }, []);

  // Before the effect resolves the fragment, show a neutral loading state so
  // the prerendered HTML never flashes the "invalid link" card.
  if (!tokenReady) {
    return (
      <CardShell title="Reset your password">
        <div className="flex justify-center py-4">
          <Spinner label="Loading" />
        </div>
      </CardShell>
    );
  }

  if (!token || linkDead) return <DeadLinkCard afterSubmit={linkDead} />;

  return <ResetPasswordCard token={token} onLinkDead={() => setLinkDead(true)} />;
}

/**
 * The form, then "Password updated" in the same card. R28 NN2 (pages L6): the
 * success that replaces the form must be announced; R30 lead review: the
 * success Alert announces itself through the page's announcer.
 */
function ResetPasswordCard({ token, onLinkDead }: { token: string; onLinkDead: () => void }) {
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const [leftWorkspaces, setLeftWorkspaces] = useState(false);

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    setError(null);

    // Client-side guards (server re-validates both — defense in depth).
    const problem = resetFormProblem(password, confirm);
    if (problem) {
      setError(problem);
      return;
    }

    setLoading(true);
    const outcome = await submitReset(fetch, token, password);
    // Before "Log in" shows, so it opens the form, not the signed-in notice.
    // R32 new-customer L2: the checked sign-out never leaves for next-auth's page.
    await signOutAfterReset(outcome, () => signOutChecked());
    setLoading(false);
    if (outcome.kind === "done") {
      setLeftWorkspaces(outcome.leftWorkspaces === true);
      setDone(true);
    } else if (outcome.kind === "invalid_link") onLinkDead();
    else setError(outcome.message);
  }

  return (
    <CardShell
      title={done ? "Password updated" : "Choose a new password"}
      description={done ? "Your password has been reset." : "Enter a new password for your account."}
    >
      {/* R30 lead review: the success Alert announces itself (components/ui/announcer.tsx). */}
      {done ? (
        <Alert variant="success" className="mb-4">
          You can now log in with your new password.
          {leftWorkspaces
            ? " This account had joined someone else's workspace before this email address was confirmed, so it was taken out of it. If you were invited, open the invite link again, or ask the workspace's owner for a new one."
            : null}
        </Alert>
      ) : null}
      {done ? (
        <Link
          href="/login"
          className="inline-block font-semibold text-primary outline-none hover:underline focus-visible:underline"
        >
          Log in
        </Link>
      ) : (
        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor="password">New password</Label>
            <div className="relative">
              <Input
                id="password"
                type={showPassword ? "text" : "password"}
                autoComplete="new-password"
                required
                minLength={8}
                className="pl-3 pr-10"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
              <button
                type="button"
                onClick={() => setShowPassword((value) => !value)}
                aria-label={showPassword ? "Hide password" : "Show password"}
                aria-pressed={showPassword}
                className="absolute inset-y-0 right-0 flex items-center px-3 text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
              >
                {showPassword ? (
                  <EyeOff aria-hidden className="h-4 w-4" />
                ) : (
                  <Eye aria-hidden className="h-4 w-4" />
                )}
              </button>
            </div>
            <p className="text-xs text-muted-foreground">At least 8 characters.</p>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="confirm">Confirm new password</Label>
            <Input
              id="confirm"
              type={showPassword ? "text" : "password"}
              autoComplete="new-password"
              required
              minLength={8}
              value={confirm}
              onChange={(e) => setConfirm(e.target.value)}
            />
          </div>

          {error ? <Alert variant="danger">{error}</Alert> : null}

          <Button type="submit" loading={loading} className="w-full">
            Reset password
          </Button>
        </form>
      )}
    </CardShell>
  );
}
