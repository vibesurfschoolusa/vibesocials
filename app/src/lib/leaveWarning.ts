/**
 * 2026-11-30: Create and Add many ask before a close, reload or link click
 * throws away a post that hasn't been sent. The picked file is already
 * uploaded, but nothing on the page could bring it back.
 */

export const CREATE_LEAVE_MESSAGE = "Leave this page? Your post isn't sent yet, and what you've added will be lost.";
export const BULK_LEAVE_MESSAGE = "Leave this page? Your posts aren't sent yet, and what you've added will be lost.";

/**
 * Create holds unsent work: a file, photos or Media item, or caption text.
 * A send in progress has its own handling, and a sent post resets the form.
 */
export function createHasUnsentWork(state: {
  hasFile: boolean;
  caption: string;
  overrides: Partial<Record<string, string | undefined>> | null;
  sending: boolean;
}): boolean {
  if (state.sending) return false;
  if (state.hasFile || state.caption.trim() !== "") return true;
  return Object.values(state.overrides ?? {}).some((text) => (text ?? "").trim() !== "");
}

/** Add many holds unsent work: items not yet created. Created rows stay on the page. */
export function bulkHasUnsentWork(state: { unsentCount: number; sending: boolean }): boolean {
  return !state.sending && state.unsentCount > 0;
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
 * window), a link opening elsewhere, a hash or same-page link, or another site
 * (the browser's own beforeunload question covers that one).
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
  if (url.pathname === here.pathname && url.search === here.search) return null;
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
 * Puts up the guard: beforeunload for close, reload and typed addresses, and a
 * capture-phase click listener on document for links inside the app, which
 * runs before React's handlers (Next's Link) see the click. Returns the remover,
 * which the page owns.
 */
export function installLeaveGuard(win: GuardWindow, doc: GuardDocument, message: string): () => void {
  let phase: "on" | "off" | "gone" = "off";

  const onBeforeUnload = (event: Event) => {
    event.preventDefault();
    (event as BeforeUnloadEvent).returnValue = "";
  };
  const onClick = (event: Event) => {
    if (leavingLinkHref(event as unknown as LeaveClick, win.location.href) === null) return;
    if (win.confirm(message)) {
      // The person chose to leave: a plain link's full page load must not ask again.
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
    doc.addEventListener("click", onClick, true);
  }
  function detach() {
    if (phase !== "on") return;
    phase = "off";
    installedGuards.delete(handle);
    win.removeEventListener("beforeunload", onBeforeUnload);
    doc.removeEventListener("click", onClick, true);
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
