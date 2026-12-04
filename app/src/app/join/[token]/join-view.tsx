"use client";

import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import Link from "next/link";
import { UserPlus } from "lucide-react";

import { Button } from "@/components/ui/button";
import { buttonVariants } from "@/components/ui/buttonVariants";
import { Card } from "@/components/ui/card";
import { EmptyState } from "@/components/ui/empty-state";
import { Skeleton } from "@/components/ui/skeleton";
import { useToast } from "@/components/ui/toast";
import { afterWorkspaceChange } from "@/lib/afterWorkspaceChange";
import { workspaceLink } from "@/server/notifications/links";

import { JOIN_FAILED_MESSAGE } from "./joinMessages";
import { answerLostText } from "@/lib/answerLost";
import { fetchOrNoAnswer } from "@/lib/requestNoAnswer";
import { tooManyTriesSentence, waitSecondsOf } from "@/lib/tooManyTriesText";
import { useRetryFocus } from "@/lib/useRetryFocus";

/** GET /api/invites/[token] preview shape. 404 (invalid/expired/revoked) is handled separately. */
interface InvitePreview {
  workspaceId: string;
  workspaceName: string;
  alreadyMember: boolean;
}

export type InviteLoad =
  | { kind: "ok"; preview: InvitePreview }
  | { kind: "invalid"; message?: string }
  | { kind: "signedOut" }
  | { kind: "unreachable"; message: string };

/** The dead-link state, with the 404 body's sentence when it has one (R10-pages L3). */
async function invalidFrom(response: Response): Promise<{ kind: "invalid"; message?: string }> {
  const body = (await response.json().catch(() => null)) as { error?: unknown } | null;
  const message = typeof body?.error === "string" && body.error.trim() !== "" ? body.error : undefined;
  return message ? { kind: "invalid", message } : { kind: "invalid" };
}

/** What the dead-link page says under its title. */
export const INVALID_INVITE_DESCRIPTION = "Ask the workspace owner for a new link.";

/** The preview's and Join's 404 body for any dead link: the page title already says it. */
const GENERIC_INVALID_BODY = "This invite link is invalid or has expired.";

/** The server's sentence when it says more than the title (a maker's link), else the next step. */
export function invalidInviteDescription(message: string | undefined): string {
  return message && message !== GENERIC_INVALID_BODY ? message : INVALID_INVITE_DESCRIPTION;
}

/** The unreachable state's sentence when the preview got no answer at all. */
export const JOIN_OFFLINE_DESCRIPTION = "The link may be fine. Check your internet connection, then press Try again.";
/** R52 pages-a L5: an answer came, so the connection works; the failure is ours. */
export const JOIN_LOAD_FAILED_DESCRIPTION = "Something went wrong on our side. Press Try again in a minute.";

/**
 * Reads the invite preview. Only a 404 means the link is dead (the uniform
 * shape for invalid, expired or revoked: no oracle beyond validity). No
 * network, a server failure or too many tries is "unreachable": the link may
 * be fine, so the page offers Try again instead of calling it invalid
 * (R5 pages L7). A 401 is signed out (R11 review). R52 pages-a L5: only no
 * answer at all blames the connection; a 429 names its wait, so Try again is
 * pressed when it can work.
 */
export async function loadInvite(fetchImpl: typeof fetch, token: string): Promise<InviteLoad> {
  let response: Response;
  try {
    response = await fetchImpl(`/api/invites/${token}`);
  } catch {
    return { kind: "unreachable", message: JOIN_OFFLINE_DESCRIPTION };
  }
  if (response.status === 404) return await invalidFrom(response);
  // R11 review: signed out in another tab; the same state as Join's 401.
  if (response.status === 401) return { kind: "signedOut" };
  const data = (await response.json().catch(() => null)) as InvitePreview | null;
  if (response.status === 429) {
    const wait = waitSecondsOf(data, response.headers.get("Retry-After"));
    return { kind: "unreachable", message: tooManyTriesSentence(wait, "press Try again") };
  }
  if (!response.ok || !data || typeof data !== "object") {
    return { kind: "unreachable", message: JOIN_LOAD_FAILED_DESCRIPTION };
  }
  return { kind: "ok", preview: data };
}

export { JOIN_FAILED_MESSAGE };
/** R11-client-journey L3: Join answered 401 (signed out in another tab, or the session ran out). */
export const JOIN_SIGNED_OUT_MESSAGE = "You were signed out. Sign in again, then open this invite link again.";
/** R28 NN2: the join may have gone through before the answer was lost. */
export const JOIN_MAYBE_JOINED_MESSAGE = answerLostText(
  "you may have joined",
  "Reload this page to see whether you're a member before you press Join workspace again.",
);

export type AcceptOutcome =
  | { kind: "joined" }
  | { kind: "invalid"; message?: string }
  | { kind: "signedOut" }
  | { kind: "failed"; message: string };

/**
 * Join. A 404 means the invite died (expired, revoked, or its maker is no
 * longer an owner) between the preview and the click: the page shows the same
 * dead-link state as the preview rather than a dead-end toast. A 401 is the
 * signed-out state, and any 5xx the try-again sentence: the server's own text
 * for those has no next step (R11-client-journey L3).
 */
export async function acceptInvite(fetchImpl: typeof fetch, token: string): Promise<AcceptOutcome> {
  try {
    const response = await fetchOrNoAnswer(`/api/invites/${token}/accept`, { method: "POST" }, fetchImpl);
    if (response.ok) return { kind: "joined" };
    if (response.status === 404) return await invalidFrom(response);
    if (response.status === 401) return { kind: "signedOut" };
    if (response.status >= 500) return { kind: "failed", message: JOIN_FAILED_MESSAGE };
    const data = (await response.json().catch(() => null)) as { error?: unknown } | null;
    return { kind: "failed", message: typeof data?.error === "string" && data.error ? data.error : JOIN_FAILED_MESSAGE };
  } catch {
    return { kind: "failed", message: JOIN_MAYBE_JOINED_MESSAGE };
  }
}

/**
 * What the page does with Join's answer. A join ends with a full load of the
 * dashboard (R14-client-journey L1: the account menu reads its workspaces once
 * per page load). R15-pages L3: `joining` stays set while the page unloads,
 * so a second press can't send a second Join and a second "Joined" toast.
 */
export function settleJoin(
  outcome: AcceptOutcome,
  ui: {
    setJoining: (joining: boolean) => void;
    setLoad: (load: InviteLoad) => void;
    setSignedOut: (signedOut: boolean) => void;
    toast: { success: (message: string) => void; error: (message: string) => void };
    workspaceName: string | undefined;
    load: (to: string) => void;
  },
): void {
  if (outcome.kind === "joined") {
    ui.toast.success(`Joined ${ui.workspaceName ?? "the workspace"}.`);
    ui.load("/");
    return;
  }
  ui.setJoining(false);
  if (outcome.kind === "invalid") ui.setLoad(outcome);
  else if (outcome.kind === "signedOut") ui.setSignedOut(true);
  else ui.toast.error(outcome.message);
}

/**
 * R6-pages L4: what joining lets a member do. Invites add members, and a
 * member's posts wait for an owner when the workspace asks for approval.
 */
export function joinPromise(requiresApproval: boolean): string {
  return requiresApproval
    ? "You'll be able to create posts for this workspace's connected accounts. An owner approves each post before it goes out."
    : "You'll be able to publish to this workspace's connected accounts.";
}

/** R11-pages L5: the states the page can end on are the whole page, so each title is its h1. */
export function JoinUnreachable({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div className="mx-auto max-w-md px-4 py-16">
      <EmptyState
        icon={<UserPlus />}
        headingLevel={1}
        title="We couldn't load this invite."
        description={message}
        action={<Button onClick={onRetry}>Try again</Button>}
      />
    </div>
  );
}

/**
 * R13-client-journey L1: the invite's workspace may not be the active one (a
 * member of A and B opening B's invite while A is active), so Go to dashboard
 * goes through /go, which checks the membership and makes it the active one.
 * R14-client-journey L1: a plain <a>, never next/link, which prefetches a
 * visible link in production and so ran /go (switching the workspace) before
 * any press; a full load also gives the account menu the new workspace.
 */
export function JoinAlreadyMember({ workspaceId, workspaceName }: { workspaceId: string; workspaceName: string }) {
  return (
    <div className="mx-auto max-w-md px-4 py-16">
      <Card className="flex flex-col items-center gap-3 p-6 text-center">
        <h1 className="max-w-full [overflow-wrap:anywhere] text-lg font-semibold text-foreground">You&apos;re already in {workspaceName}</h1>
        <p className="text-sm text-muted-foreground">You&apos;re already a member of this workspace.</p>
        <a href={workspaceLink(workspaceId, "/", null)} className={buttonVariants({ variant: "primary", className: "mt-2" })}>
          Go to dashboard
        </a>
      </Card>
    </div>
  );
}

export function JoinDeadLink({ message }: { message: string | undefined }) {
  return (
    <div className="mx-auto max-w-md px-4 py-16">
      <EmptyState
        icon={<UserPlus />}
        headingLevel={1}
        title="This invite link isn't valid anymore."
        description={invalidInviteDescription(message)}
        action={
          <Link href="/" className={buttonVariants({ variant: "primary" })}>
            Go to dashboard
          </Link>
        }
      />
    </div>
  );
}

/** R11-client-journey L3: signing in comes back to this invite (the page's own redirect does the same). */
export function JoinSignedOut({ token }: { token: string }) {
  return (
    <div className="mx-auto max-w-md px-4 py-16">
      <EmptyState
        icon={<UserPlus />}
        headingLevel={1}
        title="You weren't added to the workspace."
        description={JOIN_SIGNED_OUT_MESSAGE}
        action={
          <Link
            href={`/login?callbackUrl=${encodeURIComponent(`/join/${token}`)}`}
            className={buttonVariants({ variant: "primary" })}
          >
            Sign in
          </Link>
        }
      />
    </div>
  );
}

/** The first h1 inside `element`, depth first. */
function firstHeadingIn(element: Element | null): HTMLElement | null {
  if (!element) return null;
  for (const child of Array.from(element.children ?? [])) {
    if (child.tagName === "H1") return child as HTMLElement;
    const found = firstHeadingIn(child);
    if (found) return found;
  }
  return null;
}

/**
 * Client-rendered join flow. The parent server component gates sign-in and
 * reads whether the workspace asks for approval.
 */
export function JoinView({ token, requiresApproval = false }: { token: string; requiresApproval?: boolean }) {
  const toast = useToast();
  const [load, setLoad] = useState<InviteLoad | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [joining, setJoining] = useState(false);
  const [signedOut, setSignedOut] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void loadInvite(fetch, token).then((result) => {
      if (!cancelled) setLoad(result);
    });
    return () => {
      cancelled = true;
    };
  }, [token, attempt]);

  const preview = load?.kind === "ok" ? load.preview : null;

  // R42 pages-a L2: Try again swaps the whole page, so focus fell to the page
  // body. It goes to the loading line while the invite is read, then to the
  // result's h1. R43 new-customer L3: whichever result it is, so one rule:
  // the first h1 under the result's root.
  const statusRef = useRef<HTMLParagraphElement>(null);
  const resultRootRef = useRef<HTMLDivElement>(null);
  const resultHeadingRef = useMemo<RefObject<HTMLElement | null>>(
    () => ({
      get current() {
        return firstHeadingIn(resultRootRef.current);
      },
    }),
    [],
  );
  const retried = useRetryFocus(load === null, statusRef, [resultHeadingRef]);

  async function handleJoin() {
    setJoining(true);
    const outcome = await acceptInvite(fetch, token);
    settleJoin(outcome, {
      setJoining,
      setLoad,
      setSignedOut,
      toast,
      workspaceName: preview?.workspaceName,
      load: afterWorkspaceChange,
    });
  }

  // R14-pages L3: the page's h1 and a spoken status while the preview loads.
  // R30 PP2: the status line is on the page from the first render (Try again
  // empties it and fills it again), so it sits outside the branches below.
  return (
    <>
      <p ref={statusRef} role="status" className="sr-only">
        {load ? "" : "Loading the invite…"}
      </p>
      <div ref={resultRootRef}>{joinBody()}</div>
    </>
  );

  function joinBody() {
    if (!load) {
      return (
        <div className="mx-auto max-w-md px-4 py-16">
          <h1 className="mb-4 text-center text-lg font-semibold text-foreground">Join a workspace</h1>
          <Skeleton className="h-56 w-full" />
        </div>
      );
    }

    if (signedOut || load.kind === "signedOut") {
      return <JoinSignedOut token={token} />;
    }

    if (load.kind === "unreachable") {
      return (
        <JoinUnreachable
          message={load.message}
          onRetry={() => {
            retried();
            setLoad(null);
            setAttempt((value) => value + 1);
          }}
        />
      );
    }

    if (!preview) {
      return <JoinDeadLink message={load.kind === "invalid" ? load.message : undefined} />;
    }

    if (preview.alreadyMember) {
      return <JoinAlreadyMember workspaceId={preview.workspaceId} workspaceName={preview.workspaceName} />;
    }

    return (
      <div className="mx-auto max-w-md px-4 py-16">
        <Card className="flex flex-col items-center gap-3 p-6 text-center">
          <h1 className="max-w-full [overflow-wrap:anywhere] text-lg font-semibold text-foreground">
            Join {preview.workspaceName}?
          </h1>
          <p className="text-sm text-muted-foreground">{joinPromise(requiresApproval)}</p>
          <div className="mt-3 flex flex-col gap-2 sm:flex-row">
            <Button onClick={handleJoin} loading={joining}>
              {joining ? "Joining…" : "Join workspace"}
            </Button>
            <Link href="/" className={buttonVariants({ variant: "outline" })}>
              Cancel
            </Link>
          </div>
        </Card>
      </div>
    );
  }
}
