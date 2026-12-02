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
type GuardHistory = Pick<History, "state" | "pushState" | "back">;

/**
 * Why the guard comes down. "cleared": the work went (a send) while the page
 * stays, so the guard's history entry is used up. "unmount": the page is going,
 * usually because the app navigated, and a back() then would send the person
 * somewhere they didn't ask to go.
 */
export type LeaveGuardRemoval = "cleared" | "unmount";

/** Marks a history entry the guard pushed. Next keeps its router state in the same object. */
const GUARD_KEY = "__vsLeaveGuard";

function isGuardEntry(state: unknown): boolean {
  return typeof state === "object" && state !== null && (state as Record<string, unknown>)[GUARD_KEY] === true;
}

function pathOf(href: string): string {
  try {
    return new URL(href).pathname;
  } catch {
    return href;
  }
}

/**
 * A cleared guard's own back() whose popstate hasn't landed yet, per history.
 * A guard put up again in that gap waits for it: otherwise it would read the
 * popstate as the person pressing Back.
 */
const consumingEntry = new WeakMap<object, { then: (() => void) | null }>();

/** Every guard now up, so a leave the app starts itself can ask first. */
const installedGuards = new Set<{ ask: () => boolean; disarm: () => void }>();

/**
 * For a leave the app makes itself after changing something on the server (a
 * workspace switch, a new workspace, sign-out): those load the next page only
 * once the change is made, so beforeunload would ask too late, and Cancel
 * would keep a page whose session already changed. Ask first: true with no
 * guard up, or when the person chooses to leave (every guard is then taken
 * down, so the load asks nothing more); false on Cancel, with nothing changed.
 */
export function confirmLeaveIfUnsent(): boolean {
  const first = installedGuards.values().next().value;
  if (!first) return true;
  if (!first.ask()) return false;
  for (const guard of [...installedGuards]) guard.disarm();
  return true;
}

/**
 * Puts up the guard: beforeunload for close, reload and typed addresses, and a
 * capture-phase click listener on document for links inside the app, which
 * runs before React's handlers (Next's Link) see the click. With `history`,
 * Back is covered too: Next handles it on the client with popstate, which
 * neither of those sees, so a guard entry for this same address goes on top
 * and a popstate off it is the person pressing Back. Returns the remover.
 */
export function installLeaveGuard(
  win: GuardWindow,
  doc: GuardDocument,
  message: string,
  history?: GuardHistory,
): (why?: LeaveGuardRemoval) => void {
  let removed = false;
  // The person chose to leave by Back: nothing more is asked or undone.
  let leaving = false;
  let armed = false;
  const installedPath = pathOf(win.location.href);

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
  // Capture, so it runs before Next's own popstate listener and can keep the
  // router from moving while the question is open.
  const onPopState = (event: Event) => {
    if (!history || leaving || isGuardEntry(history.state)) return;
    event.stopImmediatePropagation();
    if (win.confirm(message)) {
      leaving = true;
      remove();
      // Off the guard entry is still this page; one more step is where they meant to go.
      history.back();
      return;
    }
    pushGuardEntry(history);
  };

  function pushGuardEntry(h: GuardHistory) {
    // Spread, never replace: Next's router keys must survive in the entry.
    h.pushState({ ...(h.state as object | null), [GUARD_KEY]: true }, "", win.location.href);
  }
  function armHistory() {
    if (!history || removed) return;
    if (!isGuardEntry(history.state)) pushGuardEntry(history);
    win.addEventListener("popstate", onPopState, { capture: true });
    armed = true;
  }
  function consumeGuardEntry(h: GuardHistory) {
    const pending: { then: (() => void) | null } = { then: null };
    const swallow = (event: Event) => {
      event.stopImmediatePropagation();
      win.removeEventListener("popstate", swallow, { capture: true });
      consumingEntry.delete(h);
      pending.then?.();
    };
    consumingEntry.set(h, pending);
    win.addEventListener("popstate", swallow, { capture: true });
    h.back();
  }
  function remove(why: LeaveGuardRemoval = "unmount") {
    if (removed) return;
    removed = true;
    installedGuards.delete(entry);
    win.removeEventListener("beforeunload", onBeforeUnload);
    doc.removeEventListener("click", onClick, true);
    if (!history || !armed) return;
    win.removeEventListener("popstate", onPopState, { capture: true });
    if (leaving || why !== "cleared") return;
    if (!isGuardEntry(history.state) || pathOf(win.location.href) !== installedPath) return;
    consumeGuardEntry(history);
  }

  // Disarmed for a leave the app makes: the history is left as it is.
  const entry = {
    ask: () => win.confirm(message),
    disarm: () => {
      leaving = true;
      remove();
    },
  };
  installedGuards.add(entry);
  win.addEventListener("beforeunload", onBeforeUnload);
  doc.addEventListener("click", onClick, true);
  if (history) {
    const pending = consumingEntry.get(history);
    if (pending) pending.then = armHistory;
    else armHistory();
  }
  return remove;
}
