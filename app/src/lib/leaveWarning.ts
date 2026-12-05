/**
 * 2026-11-30: Create and Add many ask before a close, reload or link click
 * throws away a post that hasn't been sent. The picked file is already
 * uploaded, but nothing on the page could bring it back.
 */

export const CREATE_LEAVE_MESSAGE = "Leave this page? Your post isn't sent yet, and what you've added will be lost.";
export const BULK_LEAVE_MESSAGE = "Leave this page? Your posts aren't sent yet, and what you've added will be lost.";

/**
 * R100-P: Settings, while a form there has unsaved changes. A save's refresh
 * can become a full page load after a release, and that load would take them.
 * Each guard says what it holds: only the invite link's names the link.
 */
export const SETTINGS_LEAVE_MESSAGE = "Leave this page? You have changes in Settings that aren't saved.";

/** R100-P: Settings, while a new invite link is shown and not yet copied. */
export const SETTINGS_INVITE_LEAVE_MESSAGE =
  "Leave this page? The new invite link shown here hasn't been copied, and it can't be shown again.";

/** R72 client-journey L4: /u while the client's files are still being sent. */
export const UPLOAD_LINK_LEAVE_MESSAGE = "Your files are still being sent. If you leave now, the rest won't arrive.";

/**
 * How much the guard asks about. "all": close, reload, in-app links and the
 * app's own leaves (account menu). "close": everything but in-app links, for a
 * send that is running: it carries on after an in-app navigation (R62), but a
 * close, reload, sign-out or workspace switch would cut it off (R72
 * publishing-flow L2, pages-a L1). "none": nothing up.
 */
export type LeaveLevel = "none" | "close" | "all";

type CreateWork = {
  hasFile: boolean;
  caption: string;
  overrides: Partial<Record<string, string | undefined>> | null;
  sending: boolean;
};

function createHoldsWork(state: CreateWork): boolean {
  if (state.hasFile || state.caption.trim() !== "") return true;
  return Object.values(state.overrides ?? {}).some((text) => (text ?? "").trim() !== "");
}

/** Create's level: its work is a file, photos or Media item, or caption text. A sent post resets the form. */
export function createLeaveLevel(state: CreateWork): LeaveLevel {
  if (!createHoldsWork(state)) return "none";
  return state.sending ? "close" : "all";
}

/** Create holds work that isn't being sent: what its kept draft (lib/createDraft.ts) is for. */
export function createHasUnsentWork(state: CreateWork): boolean {
  return createLeaveLevel(state) === "all";
}

/** Add many's level: its work is the items not yet created. Created rows stay on the page. */
export function bulkLeaveLevel(state: { unsentCount: number; sending: boolean }): LeaveLevel {
  if (state.unsentCount === 0) return "none";
  return state.sending ? "close" : "all";
}

type ElementLike = { nodeName?: string; parentNode?: unknown; getAttribute?(name: string): string | null };

export type LeaveClick = {
  target: unknown;
  button?: number;
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
  defaultPrevented?: boolean;
};

/**
 * The address a click is about to leave this page for, or null when it isn't
 * one the guard should ask about: a modified or non-left click (new tab or
 * window), a link opening elsewhere, a link to this same path, or another site
 * (the browser's own beforeunload question covers that one). R72 pages-a L2: a
 * same path with another query is not a leave either: Next keeps the page and
 * its work mounted, so taking the guard down on OK left that work unguarded.
 */
export function leavingLinkHref(event: LeaveClick, currentHref: string): string | null {
  if (event.defaultPrevented) return null;
  if ((event.button ?? 0) !== 0) return null;
  if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return null;

  let node = event.target as ElementLike | null;
  while (node && String(node.nodeName ?? "").toUpperCase() !== "A") node = (node.parentNode as ElementLike | null) ?? null;
  if (!node || typeof node.getAttribute !== "function") return null;

  const target = node.getAttribute("target");
  if (target && target !== "_self") return null;
  if (node.getAttribute("download") !== null) return null;
  const href = node.getAttribute("href");
  if (href === null) return null;

  let url: URL;
  let here: URL;
  try {
    url = new URL(href, currentHref);
    here = new URL(currentHref);
  } catch {
    return null;
  }
  if (url.origin !== here.origin) return null;
  if (url.pathname === here.pathname) return null;
  return url.href;
}


type GuardWindow = Pick<Window, "addEventListener" | "removeEventListener" | "confirm"> & { location: { href: string } };
type GuardDocument = Pick<Document, "addEventListener" | "removeEventListener">;

type GuardHandle = { ask: () => boolean; disarm: () => void; rearm: () => void };

/** Every guard now up, so a leave the app starts itself can ask first. */
const installedGuards = new Set<GuardHandle>();
/** The guards the last confirmed app leave took down, to put back if that leave fails. */
const disarmedGuards = new Set<GuardHandle>();

/**
 * For a leave the app makes itself after changing something on the server (a
 * workspace switch, a new workspace, sign-out): those load the next page only
 * once the change is made, so beforeunload would ask too late, and Cancel
 * would keep a page whose session already changed. Ask first: true with no
 * guard up, or when the person chooses to leave (every guard is then taken
 * down, so the load asks nothing more); false on Cancel, with nothing changed.
 * When the change then fails and the page stays, call rearmLeaveGuards().
 */
export function confirmLeaveIfUnsent(): boolean {
  const first = installedGuards.values().next().value;
  if (!first) return true;
  if (!first.ask()) return false;
  disarmedGuards.clear();
  for (const guard of [...installedGuards]) {
    guard.disarm();
    disarmedGuards.add(guard);
  }
  return true;
}

/**
 * Puts back, without asking, the guards confirmLeaveIfUnsent took down: the
 * leave failed, and the work is still on the page. A guard its page removed
 * in the meantime stays down.
 */
export function rearmLeaveGuards(): void {
  const guards = [...disarmedGuards];
  disarmedGuards.clear();
  for (const guard of guards) guard.rearm();
}

/**
 * R100-P: for a full load the app starts after a change that is already made
 * (Settings: leave or delete the workspace, delete the account, the sign-out
 * after a password change). Asking then is too late, and Cancel would keep a
 * page whose workspace or session is gone: every guard comes down unasked.
 */
export function dropLeaveGuards(): void {
  disarmedGuards.clear();
  for (const guard of [...installedGuards]) guard.disarm();
}

/**
 * Puts up the guard: beforeunload for close, reload and typed addresses, and,
 * at the "all" level, a capture-phase click listener on document for links
 * inside the app, which runs before React's handlers (Next's Link) see the
 * click. Either level is listed for confirmLeaveIfUnsent. Returns the remover,
 * which the page owns.
 */
export function installLeaveGuard(
  win: GuardWindow,
  doc: GuardDocument,
  message: string,
  level: "close" | "all" = "all",
): () => void {
  let phase: "on" | "off" | "gone" = "off";

  const onBeforeUnload = (event: Event) => {
    event.preventDefault();
    (event as BeforeUnloadEvent).returnValue = "";
  };
  const onClick = (event: Event) => {
    if (leavingLinkHref(event as unknown as LeaveClick, win.location.href) === null) return;
    if (win.confirm(message)) {
      // The person chose to leave: a plain link's full page load must not ask
      // again, and nor must another guard on the page (Settings has one per form).
      for (const other of [...installedGuards]) if (other !== handle) other.disarm();
      remove();
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation?.();
  };

  function attach() {
    if (phase !== "off") return;
    phase = "on";
    installedGuards.add(handle);
    win.addEventListener("beforeunload", onBeforeUnload);
    if (level === "all") doc.addEventListener("click", onClick, true);
  }
  function detach() {
    if (phase !== "on") return;
    phase = "off";
    installedGuards.delete(handle);
    win.removeEventListener("beforeunload", onBeforeUnload);
    if (level === "all") doc.removeEventListener("click", onClick, true);
  }
  function remove() {
    if (phase === "gone") return;
    detach();
    phase = "gone";
    disarmedGuards.delete(handle);
  }

  const handle: GuardHandle = {
    ask: () => win.confirm(message),
    disarm: detach,
    rearm: attach,
  };

  attach();
  return remove;
}
