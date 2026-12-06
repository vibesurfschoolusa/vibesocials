"use client";

import { useEffect, useId, useRef, useState } from "react";
import Link from "next/link";
import { useSession } from "next-auth/react";
import { Check, ChevronDown, CircleHelp, Download, LayoutGrid, LogOut, Mail, Plus, Shield } from "lucide-react";
import type { WorkspaceRole } from "@prisma/client";

import { accountInitials, accountLabel, accountWorkspaceLine } from "@/lib/accountInitials";
import { answerLostText } from "@/lib/answerLost";
import { afterWorkspaceChange } from "@/lib/afterWorkspaceChange";
import { cn } from "@/lib/cn";
import { confirmLeaveIfUnsent, rearmLeaveGuards } from "@/lib/leaveWarning";
import { fetchOrNoAnswer } from "@/lib/requestNoAnswer";
import { contactUsHref } from "@/lib/contactUs";
import { newestAnswer, subscribeWorkspaceChange } from "@/lib/workspaceChangeEvent";
import { Button } from "@/components/ui/button";
import { confirmFailureText, keepAtLeftEdge } from "@/components/ui/dialog";
import { CharacterCount, refuseOverLimit } from "@/components/ui/character-count";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { useToast } from "@/components/ui/toast";
import { useSignedInAccount } from "@/components/signed-in-swap";
import { signOutButtonFailureText, signOutChecked, type SignOutCheck } from "@/lib/signOutChecked";
import { InstallInstructionsDialog, useInstallApp } from "./install-app";
import { ThemeToggle } from "./theme-toggle";

/**
 * R41 pages L5: a switch only sets the active-workspace cookie, so asking
 * again is always safe, and a failed one says to.
 */
export const SWITCH_FAILED_MESSAGE = "Couldn't switch workspaces. Try again.";

/**
 * What an answered, failed switch says: a refusal's own sentence (not a
 * member, too many requests); for a 5xx or a refusal without one,
 * SWITCH_FAILED_MESSAGE. No answer (or an unreadable 5xx) keeps the shared
 * lost-answer wording of confirmFailureText, as every data change does.
 */
export function switchFailureText(status: number, data: { error?: unknown } | null): string {
  if (status >= 500) return SWITCH_FAILED_MESSAGE;
  return typeof data?.error === "string" && data.error !== "" ? data.error : SWITCH_FAILED_MESSAGE;
}

/** GET /api/workspaces list item (design doc §4/§7) — the switcher's data. */
interface WorkspaceSummary {
  id: string;
  name: string;
  role: WorkspaceRole;
  isActive: boolean;
}

/** Sent by GET /api/workspaces only to the app's operator; never named in this file. */
interface OperatorLink {
  href: string;
  label: string;
}

/**
 * One read of GET /api/workspaces, for the page load; `onList` gets a good
 * answer unless a read started later has shown its own. The answer cancels it.
 */
export function readWorkspaceListOnce(
  onList: (workspaces: WorkspaceSummary[]) => void,
  fetchImpl: typeof fetch = fetch,
  reads = newestAnswer(),
): () => void {
  let cancelled = false;
  const show = reads.next();
  fetchImpl("/api/workspaces")
    .then((response) => (response.ok ? response.json() : null))
    .then((data: { workspaces?: WorkspaceSummary[] } | null) => {
      if (!cancelled && Array.isArray(data?.workspaces) && show()) onList(data.workspaces);
    })
    .catch(() => {});
  return () => {
    cancelled = true;
  };
}

/**
 * R16: re-reads GET /api/workspaces on each announceWorkspaceChange (a rename,
 * an owner stepping down), which keep the page, in the same order as `reads`.
 * The answer stops listening, and an answer that arrives after that is dropped.
 */
export function watchWorkspaceList(
  onList: (workspaces: WorkspaceSummary[]) => void,
  fetchImpl: typeof fetch = fetch,
  reads = newestAnswer(),
): () => void {
  let stopped = false;
  const unsubscribe = subscribeWorkspaceChange(() => {
    const show = reads.next();
    fetchImpl("/api/workspaces")
      .then((response) => (response.ok ? response.json() : null))
      .then((data: { workspaces?: WorkspaceSummary[] } | null) => {
        if (!stopped && Array.isArray(data?.workspaces) && show()) onList(data.workspaces);
      })
      .catch(() => {});
  });
  return () => {
    stopped = true;
    unsubscribe();
  };
}

/** Escape closes the menu and puts focus back on its button. */
export function closeOnEscape(key: string, close: () => void, focusButton: () => void): boolean {
  if (key !== "Escape") return false;
  close();
  focusButton();
  return true;
}

/**
 * R24 pages L6: Cancel in the New workspace form removes the focused button, so
 * the "New workspace" button that comes back takes focus (once, when asked).
 */
export function focusWhenPending(node: { focus(): void } | null, pending: { current: boolean }): void {
  if (!node || !pending.current) return;
  pending.current = false;
  node.focus();
}

/**
 * R27 MM3 (new-customer L1): when the answer to Create is lost the workspace
 * may exist, and pressing Create again would make a second one. Never
 * "nothing changed".
 */
export const WORKSPACE_MAYBE_MADE_MESSAGE = answerLostText(
  "the workspace may have been made",
  "Open this menu again and check the workspace list before you create it again.",
);

/** What a refused or unreadable Create workspace answer says. */
/** Counted as the create route counts: runs of spaces collapsed, trimmed. */
function collapsedLength(text: string): number {
  return text.replace(/\s+/g, " ").trim().length;
}

/** The create route's WORKSPACE_NAME_MAX_LENGTH (account-menu.nameField.live.test.ts ties them). */
export const NEW_WORKSPACE_NAME_MAX_LENGTH = 60;
/** The create route's own sentence for a longer name, shown without sending it. */
export const NEW_WORKSPACE_NAME_TOO_LONG_TEXT = `Give the workspace a name of up to ${NEW_WORKSPACE_NAME_MAX_LENGTH} characters.`;

export function createWorkspaceFailureText(status: number, data: { error?: unknown } | null): string {
  if (typeof data?.error === "string" && data.error) return data.error;
  if (status >= 500) return WORKSPACE_MAYBE_MADE_MESSAGE;
  return "Couldn't create the workspace. Try again.";
}

/**
 * R29 OO1 (new-customer L2): a sign-out that fails (offline, a lost answer)
 * says so with the Log in notice's sentence, and the menu stays open, so
 * nobody leaves a shared computer thinking they are signed out. R32
 * new-customer L2: through signOutChecked (a csrf=true answer is a failure
 * too), and the page loads home only after it, never next-auth's own page.
 */
export async function signOutFromMenu(
  signOutFn: () => Promise<SignOutCheck>,
  close: () => void,
  showError: (message: string) => void,
  leave: (url: string) => void = (url) => window.location.assign(url),
  // 2026-12-01: asked before signing out; the page's own leave question would come after it.
  confirmLeave: () => boolean = confirmLeaveIfUnsent,
  // Still signed in on this page, with its work: its leave question is back.
  rearmGuards: () => void = rearmLeaveGuards,
): Promise<void> {
  if (!confirmLeave()) return;
  const check = await signOutFn();
  if (!check.ok) {
    rearmGuards();
    showError(signOutButtonFailureText(check.kind));
    return;
  }
  close();
  leave("/");
}

/**
 * Account dropdown: signed-in email, workspace switcher, theme toggle, Help, Contact us,
 * "Install app" (hidden when already installed) and sign-out. Implemented as a labelled popover (not an ARIA menu, since it
 * hosts a control group) with Esc-to-close, outside-click-to-close, and focus
 * returned to the trigger.
 */
export function AccountMenu() {
  const { status } = useSession();
  // R19 new-customer L1: the person the session names, by the same rule as the app frame.
  const account = useSignedInAccount();
  const toast = useToast();
  const email = account?.email ?? "";
  const name = account?.name?.trim() ?? "";
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const panelId = useId();
  const newWorkspaceCountId = useId();
  const newWorkspaceInputRef = useRef<HTMLInputElement>(null);
  const installApp = useInstallApp();
  // The operator's link (2026-11-10): whatever GET /api/workspaces sends, which
  // is nothing for everyone else, so this file names no path or label of its own.
  const [operatorLink, setOperatorLink] = useState<OperatorLink | null>(null);
  // S1: with billing on, the route sends the sentence that a plan covers one workspace.
  const [newWorkspaceNote, setNewWorkspaceNote] = useState<string | null>(null);

  // Team Workspaces (Task 7) — the switcher's memberships. Fetched fresh every
  // time the popover opens (a cheap, membership-checked route) rather than
  // cached across opens, so a switch made elsewhere (another tab/device) is
  // always reflected the next time this menu is opened.
  const [workspaces, setWorkspaces] = useState<WorkspaceSummary[] | null>(null);
  const [workspacesLoading, setWorkspacesLoading] = useState(false);
  const [switchingId, setSwitchingId] = useState<string | null>(null);
  // 2026-11-08: "New workspace" (one per client). The name field opens in place.
  const [creatingWorkspace, setCreatingWorkspace] = useState(false);
  const [newWorkspaceName, setNewWorkspaceName] = useState("");
  const [createBusy, setCreateBusy] = useState(false);
  const focusNewWorkspaceButton = useRef(false);
  // The page-load, menu-open and announce reads share one order: the later one shows.
  const [reads] = useState(newestAnswer);

  useEffect(() => {
    if (!open) return;

    function onPointerDown(event: MouseEvent) {
      if (containerRef.current?.contains(event.target as Node)) return;
      setOpen(false);
    }
    function onKeyDown(event: KeyboardEvent) {
      closeOnEscape(event.key, () => setOpen(false), () => buttonRef.current?.focus());
    }

    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- loads workspaces when the menu opens; pre-existing pattern newly flagged by react-hooks 7.1 (required by eslint-config-next 16.4)
    setWorkspacesLoading(true);
    const show = reads.next();

    (async () => {
      try {
        const response = await fetch("/api/workspaces");
        if (!response.ok) throw new Error("Failed to load workspaces");
        const data: { workspaces: WorkspaceSummary[]; operatorLink?: OperatorLink; newWorkspaceNote?: unknown } =
          await response.json();
        if (!cancelled) {
          if (show()) setWorkspaces(data.workspaces);
          setOperatorLink(
            typeof data.operatorLink?.href === "string" && typeof data.operatorLink.label === "string"
              ? data.operatorLink
              : null,
          );
          setNewWorkspaceNote(typeof data.newWorkspaceNote === "string" ? data.newWorkspaceNote : null);
        }
      } catch {
        // Leave `workspaces` at its previous value (null on first failure) —
        // the render below already renders nothing for the workspace section
        // when there's no active workspace resolved, so a fetch failure just
        // degrades to "no workspace shown" rather than a dedicated error UI.
        // Sign-out/theme controls in the rest of the menu stay unaffected.
      } finally {
        if (!cancelled) setWorkspacesLoading(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [open, reads]);

  // The button's second line names the active workspace when there are several,
  // so it needs the list before the menu is first opened: one read per page
  // load. Opening the menu still fetches it fresh; a failure only drops the line.
  // A change of the active workspace ends in a full load (afterWorkspaceChange);
  // a rename or a role change of one's own is announced, and read again below.
  // A menu-open read started later wins over this one, as `current ?? loaded` did.
  useEffect(() => readWorkspaceListOnce(setWorkspaces, fetch, reads), [reads]);

  useEffect(() => watchWorkspaceList(setWorkspaces, fetch, reads), [reads]);

  async function handleSwitch(workspace: WorkspaceSummary) {
    if (workspace.isActive || switchingId) return;
    // 2026-12-01: unsent work on the page is asked about before the session
    // changes; the reload's own question would come after it.
    if (!confirmLeaveIfUnsent()) return;
    setSwitchingId(workspace.id);
    try {
      const response = await fetchOrNoAnswer("/api/workspaces/switch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ workspaceId: workspace.id }),
      });
      if (!response.ok) {
        const data = (await response.json().catch(() => null)) as { error?: string } | null;
        // The page stays on this workspace, with its work: its leave question is back.
        rearmLeaveGuards();
        toast.error(switchFailureText(response.status, data));
        setSwitchingId(null);
        return;
      }
      setOpen(false);
      // 2026-11-01 audit: `router.refresh()` only re-renders server components,
      // so every client-fetched view (Queue, Activity, Media, Settings…) kept
      // showing the PREVIOUS workspace's data and acting on it 404'd. A full
      // load of the current page remounts every client component, which
      // refetches under the new active workspace. `switchingId` is left set on
      // purpose: the page is unloading, and the buttons staying disabled stops
      // a second switch from racing the navigation. The page loads without the
      // last workspace's one-time message (R16).
      afterWorkspaceChange();
    } catch (error) {
      const text = confirmFailureText(error);
      if (text) toast.error(text);
      rearmLeaveGuards();
      setSwitchingId(null);
    }
  }

  async function handleCreateWorkspace(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const name = newWorkspaceName.trim();
    if (!name || createBusy) return;
    // R45 new-customer L1: the route counts one of the owner's creations
    // before it checks the name, so a name it would refuse is never sent.
    const refused = refuseOverLimit(
      [
        {
          text: newWorkspaceName,
          max: NEW_WORKSPACE_NAME_MAX_LENGTH,
          count: collapsedLength,
          sentence: NEW_WORKSPACE_NAME_TOO_LONG_TEXT,
          field: newWorkspaceInputRef.current,
        },
      ],
      (sentence) => toast.error(sentence),
    );
    if (refused) return;
    // A new workspace becomes the active one: asked before, as a switch.
    if (!confirmLeaveIfUnsent()) return;
    setCreateBusy(true);
    try {
      const response = await fetchOrNoAnswer("/api/workspaces", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name }),
      });
      if (!response.ok) {
        const data = (await response.json().catch(() => null)) as { error?: string } | null;
        rearmLeaveGuards();
        toast.error(createWorkspaceFailureText(response.status, data));
        setCreateBusy(false);
        return;
      }
      // The new workspace is now the active one (cookie set by the route). A
      // full navigation remounts every client view under it, like a switch;
      // Settings first, since a new workspace's first job is connecting accounts.
      afterWorkspaceChange("/settings");
    } catch (error) {
      const text = confirmFailureText(error, WORKSPACE_MAYBE_MADE_MESSAGE);
      if (text) toast.error(text);
      rearmLeaveGuards();
      setCreateBusy(false);
    }
  }

  const initials = accountInitials(name, email);
  const activeWorkspace = workspaces?.find((workspace) => workspace.isActive) ?? null;
  const workspaceLine = accountWorkspaceLine(workspaces);

  // While the session loads, the optimistic app frame keeps the button; once
  // read, a session that names nobody gets no menu.
  const signedOut = !account && status !== "loading";

  // R30 PP2: the loading line sits outside the panel and the signed-out check,
  // so it is on the page from the first render; only its text changes.
  return (
    <>
      <p role="status" className="sr-only">{!signedOut && open && workspacesLoading ? "Loading workspaces…" : ""}</p>
      {signedOut ? null : (
        <div ref={containerRef} className="relative">
          <button
            ref={buttonRef}
            type="button"
            onClick={() => setOpen((value) => !value)}
            // On a phone the label is hidden and the initials are decorative, so this names the button.
            aria-label={`Account menu for ${accountLabel(name, email)}${workspaceLine ? `, workspace ${workspaceLine}` : ""}`}
            aria-expanded={open}
            aria-controls={open ? panelId : undefined}
            className="flex items-center gap-2 rounded-[var(--radius)] border border-border bg-card px-2 py-1.5 text-sm outline-none transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
          >
            {/* The person's initials in the logo's colours: the brand's gradient as a ring around its navy. */}
            <span
              aria-hidden
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-[conic-gradient(from_200deg,#448be5,#06d6e8,#0bce96,#f46955,#f33574,#ab42b7,#448be5)] p-[2px]"
            >
              <span className="flex h-full w-full items-center justify-center rounded-full bg-[#111e2b] text-[0.6875rem] font-semibold tracking-wide text-white">
                {initials}
              </span>
            </span>
            <span className="hidden min-w-0 flex-col items-start text-left leading-tight sm:flex">
              <span className="max-w-[11rem] truncate font-medium text-foreground">{accountLabel(name, email)}</span>
              {/* Only with several workspaces (one per client): which one you are posting in. */}
              {workspaceLine ? (
                <span title={workspaceLine} className="max-w-[11rem] truncate text-xs text-muted-foreground">{workspaceLine}</span>
              ) : null}
            </span>
            <ChevronDown
              aria-hidden
              className={cn(
                "h-4 w-4 text-muted-foreground transition-transform",
                open && "rotate-180",
              )}
            />
          </button>

          {open ? (
            <div
              id={panelId}
              role="group"
              aria-label="Account"
              // R79: it holds the New workspace field, beside which an extension (Grammarly) adds
              // its own elements; like a dialog, it never scrolls sideways.
              onScroll={keepAtLeftEdge}
              // R77-U: never taller than the window (bar h-16 plus a gap); the list below scrolls first.
              className="absolute right-0 z-50 mt-2 max-h-[calc(100dvh_-_5rem)] w-72 overflow-x-hidden overflow-y-auto overscroll-contain rounded-[calc(var(--radius)+0.125rem)] border border-border bg-card p-1.5 text-card-foreground shadow-lg"
            >
              <div className="px-2 py-2">
                <p className="text-xs text-muted-foreground">Signed in as</p>
                <p className="truncate text-sm font-medium text-foreground">
                  {name || email || "Your account"}
                </p>
                {name && email ? <p className="truncate text-xs text-muted-foreground">{email}</p> : null}
              </div>

              <div className="my-1 h-px bg-border" />

              <div className="px-2 py-2">
                <p className="text-xs text-muted-foreground">Workspace</p>
                {workspacesLoading ? (
                  <Skeleton className="mt-1.5 h-5 w-32" />
                ) : activeWorkspace ? (
                  <p title={activeWorkspace.name} className="truncate text-sm font-medium text-foreground">
                    {activeWorkspace.name}
                  </p>
                ) : null}

                {!workspacesLoading && workspaces && workspaces.length > 1 ? (
                  <Link
                    href="/workspaces"
                    onClick={() => setOpen(false)}
                    className="mt-2 flex items-center gap-2 rounded-[var(--radius)] px-2 py-1.5 text-sm text-foreground outline-none transition-colors hover:bg-accent focus-visible:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <LayoutGrid aria-hidden className="h-4 w-4 text-muted-foreground" />
                    All workspaces
                  </Link>
                ) : null}

                {!workspacesLoading && workspaces && workspaces.length > 1 ? (
                  <div
                    role="group"
                    aria-label="Switch workspace"
                    // Scrolls on its own so Sign out stays in view; 31rem is the rest of
                    // the panel, and 4rem keeps two rows on a short window.
                    className="mt-2 flex max-h-[max(4rem,calc(100dvh_-_31rem))] flex-col gap-0.5 overflow-y-auto overscroll-contain"
                  >
                    {workspaces.map((workspace) => (
                      <button
                        key={workspace.id}
                        type="button"
                        aria-pressed={workspace.isActive}
                        aria-disabled={switchingId !== null || undefined}
                        onClick={() => handleSwitch(workspace)}
                        className={cn(
                          "flex items-center justify-between gap-2 rounded-[var(--radius)] px-2 py-1.5 text-left text-sm outline-none transition-colors hover:bg-accent focus-visible:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring aria-disabled:opacity-60",
                          workspace.isActive ? "text-foreground" : "text-muted-foreground",
                        )}
                      >
                        <span title={workspace.name} className="min-w-0 flex-1 truncate">{workspace.name}</span>
                        <span className="shrink-0 text-xs text-muted-foreground">
                          {workspace.role === "owner" ? "Owner" : "Member"}
                        </span>
                        {workspace.isActive ? (
                          <Check aria-hidden className="h-4 w-4 shrink-0 text-primary" />
                        ) : (
                          <span aria-hidden className="h-4 w-4 shrink-0" />
                        )}
                      </button>
                    ))}
                  </div>
                ) : null}

                {!workspacesLoading ? (
                  creatingWorkspace ? (
                    <form onSubmit={handleCreateWorkspace} className="mt-2 flex flex-col gap-2">
                      <Input
                        ref={newWorkspaceInputRef}
                        autoFocus
                        aria-label="New workspace name"
                        placeholder="Client or business name"
                        value={newWorkspaceName}
                        onChange={(event) => setNewWorkspaceName(event.target.value)}
                        readOnly={createBusy}
                        aria-describedby={newWorkspaceCountId}
                      />
                      <CharacterCount
                        id={newWorkspaceCountId}
                        label="New workspace name"
                        text={newWorkspaceName}
                        count={collapsedLength}
                        max={NEW_WORKSPACE_NAME_MAX_LENGTH}
                        action="create the workspace"
                      />
                      {newWorkspaceNote ? <p className="text-xs text-muted-foreground">{newWorkspaceNote}</p> : null}
                      <div className="flex justify-end gap-2">
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          aria-disabled={createBusy || undefined}
                          onClick={() => {
                            if (createBusy) return;
                            focusNewWorkspaceButton.current = true;
                            setCreatingWorkspace(false);
                            setNewWorkspaceName("");
                          }}
                        >
                          Cancel
                        </Button>
                        <Button type="submit" size="sm" loading={createBusy} disabled={!newWorkspaceName.trim()}>
                          {createBusy ? "Creating…" : "Create"}
                        </Button>
                      </div>
                    </form>
                  ) : (
                    <button
                      ref={(node) => focusWhenPending(node, focusNewWorkspaceButton)}
                      type="button"
                      onClick={() => setCreatingWorkspace(true)}
                      disabled={switchingId !== null}
                      className="mt-2 flex w-full items-center gap-2 rounded-[var(--radius)] px-2 py-1.5 text-left text-sm text-muted-foreground outline-none transition-colors hover:bg-accent hover:text-foreground focus-visible:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60"
                    >
                      <Plus aria-hidden className="h-4 w-4" />
                      New workspace
                    </button>
                  )
                ) : null}
              </div>

              <div className="my-1 h-px bg-border" />
              <div className="flex items-center justify-between gap-2 px-2 py-2">
                <span className="text-sm text-muted-foreground">Theme</span>
                <ThemeToggle />
              </div>
              <div className="my-1 h-px bg-border" />
              <Link
                href="/help"
                onClick={() => setOpen(false)}
                className="flex w-full items-center gap-2 rounded-[var(--radius)] px-2 py-2 text-left text-sm text-foreground outline-none transition-colors hover:bg-accent focus-visible:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <CircleHelp aria-hidden className="h-4 w-4 text-muted-foreground" />
                Help
              </Link>
              {/* S1: for everyone signed in; the email names the workspace and carries its id. */}
              <a
                href={contactUsHref(activeWorkspace)}
                onClick={() => setOpen(false)}
                className="flex w-full items-center gap-2 rounded-[var(--radius)] px-2 py-2 text-left text-sm text-foreground outline-none transition-colors hover:bg-accent focus-visible:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <Mail aria-hidden className="h-4 w-4 text-muted-foreground" />
                Contact us
              </a>
              {operatorLink ? (
                <Link
                  href={operatorLink.href}
                  onClick={() => setOpen(false)}
                  className="flex w-full items-center gap-2 rounded-[var(--radius)] px-2 py-2 text-left text-sm text-foreground outline-none transition-colors hover:bg-accent focus-visible:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <Shield aria-hidden className="h-4 w-4 text-muted-foreground" />
                  {operatorLink.label}
                </Link>
              ) : null}
              {installApp.available ? (
                <button
                  type="button"
                  onClick={() => {
                    // R27 MM3: the instructions dialog returns focus to what had it when it opened.
                    buttonRef.current?.focus();
                    setOpen(false);
                    installApp.install();
                  }}
                  className="flex w-full items-center gap-2 rounded-[var(--radius)] px-2 py-2 text-left text-sm text-foreground outline-none transition-colors hover:bg-accent focus-visible:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <Download aria-hidden className="h-4 w-4 text-muted-foreground" />
                  Install app
                </button>
              ) : null}
              <button
                type="button"
                onClick={() => void signOutFromMenu(signOutChecked, () => setOpen(false), toast.error)}
                className="flex w-full items-center gap-2 rounded-[var(--radius)] px-2 py-2 text-left text-sm text-foreground outline-none transition-colors hover:bg-accent focus-visible:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <LogOut aria-hidden className="h-4 w-4 text-muted-foreground" />
                Sign out
              </button>
            </div>
          ) : null}

          <InstallInstructionsDialog
            open={installApp.instructionsOpen}
            onOpenChange={installApp.setInstructionsOpen}
          />
        </div>
      )}
    </>
  );
}
