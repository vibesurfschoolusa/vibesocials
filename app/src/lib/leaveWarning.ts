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
type GuardHistory = Pick<History, "state" | "pushState" | "back" | "length">;

/**
 * Why the guard comes down. "cleared": the work went (a send) while the page
 * stays, so the guard's history entry is used up. "unmount": the page is going,
 * usually because the app navigated, and a back() then would send the person
 * somewhere they didn't ask to go.
 */
export type LeaveGuardRemoval = "cleared" | "unmount";

/** Marks a history entry the guard pushed. Next keeps its router state in the same object. */
const GUARD_KEY = "__vsLeaveGuard";

/**
 * How long a Back the person confirmed may take to land. Past it, back() went
 * nowhere (nothing behind the page), so the guard goes up again.
 */
const BACK_WAIT_MS = 400;

function isGuardEntry(state: unknown): boolean {
  return typeof state === "object" && state !== null && (state as Record<string, unknown>)[GUARD_KEY] === true;
}

/** The page an address shows (origin, path and query): a #fragment is still the same page. */
function addressOf(href: string): string {
  try {
    const url = new URL(href);
    return url.origin + url.pathname + url.search;
  } catch {
    const hash = href.indexOf("#");
    return hash < 0 ? href : href.slice(0, hash);
  }
}

/**
 * The history the guard may use for Back, or undefined when it can't push,
 * step back or hear popstate (an old or embedded browser, a test's window).
 */
function backHandlingHistory(win: GuardWindow, history: GuardHistory | undefined): GuardHistory | undefined {
  if (!history || typeof history.pushState !== "function" || typeof history.back !== "function") return undefined;
  if (typeof win.addEventListener !== "function" || typeof win.removeEventListener !== "function") return undefined;
  return history;
}

/**
 * A cleared guard's own back() whose popstate hasn't landed yet, per history.
 * A guard put up again in that gap waits for it: otherwise it would read the
 * popstate as the person pressing Back.
 */
const consumingEntry = new WeakMap<object, { then: (() => void) | null }>();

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
 * runs before React's handlers (Next's Link) see the click. With `history`,
 * Back and Forward are covered too: Next handles them on the client with
 * popstate, which neither of those sees. A guard entry for this same address
 * goes on top, so Back first lands on the page's own entry, where the guard
 * can ask; a step to another address asks before Next moves. Returns the
 * remover, which the page owns.
 */
export function installLeaveGuard(
  win: GuardWindow,
  doc: GuardDocument,
  message: string,
  maybeHistory?: GuardHistory,
): (why?: LeaveGuardRemoval) => void {
  // Back handling only where the history can take it; close, reload and links are guarded regardless.
  const history = backHandlingHistory(win, maybeHistory);
  let phase: "on" | "off" | "gone" = "off";
  // The person (or the app, through confirmLeaveIfUnsent) chose to leave: no
  // guard entry is used up, since the history is theirs now.
  let leaving = false;
  let historyArmed = false;
  // The guard entry as it was set up: Cancel puts back exactly this, so the
  // page, the address bar and a reload agree.
  let guardHref = win.location.href;
  let guardState: object | null = null;
  let backWait: ReturnType<typeof setTimeout> | null = null;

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
    if (!history || leaving) return;
    if (addressOf(win.location.href) !== addressOf(guardHref)) {
      // A step to another page (Forward off a stale guard entry, or past
      // the page's own entry): OK lets Next take it where they asked.
      if (win.confirm(message)) {
        leaving = true;
        remove();
        return;
      }
      event.stopImmediatePropagation();
      pushGuardEntry(history);
      return;
    }
    // Forward into a guard entry of this page is no leave, and nor is a
    // #fragment link (Skip to content) or a step between such entries.
    if (isGuardEntry(history.state) || win.location.href !== guardHref) return;
    event.stopImmediatePropagation();
    if (win.confirm(message)) {
      leaveByBack(history);
      return;
    }
    pushGuardEntry(history);
  };
  // The popstate of the person's confirmed Back. Landing on another page is
  // the leave they chose; still on this page, the work is too, so the guard is.
  const onBackLanded = () => {
    clearBackWait();
    if (addressOf(win.location.href) === addressOf(guardHref)) restore();
  };

  function pushGuardEntry(h: GuardHistory) {
    h.pushState(guardState, "", guardHref);
  }
  function attach() {
    if (phase !== "off") return;
    phase = "on";
    installedGuards.add(handle);
    win.addEventListener("beforeunload", onBeforeUnload);
    doc.addEventListener("click", onClick, true);
    if (historyArmed) win.addEventListener("popstate", onPopState, { capture: true });
  }
  function detach() {
    if (phase !== "on") return;
    phase = "off";
    installedGuards.delete(handle);
    win.removeEventListener("beforeunload", onBeforeUnload);
    doc.removeEventListener("click", onClick, true);
    win.removeEventListener("popstate", onPopState, { capture: true });
  }
  function armHistory() {
    if (!history || phase === "gone") return;
    // The tab's first entry: the browser's Back is off, so there is nothing to catch.
    if (history.length <= 1) return;
    guardHref = win.location.href;
    if (isGuardEntry(history.state)) {
      // A guard entry left by an earlier visit: this page's, so it serves again.
      guardState = history.state as object;
    } else {
      // Spread, never replace: Next's router keys must survive in the entry.
      guardState = { ...(history.state as object | null), [GUARD_KEY]: true };
      pushGuardEntry(history);
    }
    historyArmed = true;
    if (phase === "on") win.addEventListener("popstate", onPopState, { capture: true });
  }
  function leaveByBack(h: GuardHistory) {
    leaving = true;
    detach();
    win.addEventListener("popstate", onBackLanded, { capture: true });
    backWait = setTimeout(() => {
      // back() went nowhere: the work is still here, so the guard is too.
      clearBackWait();
      restore();
    }, BACK_WAIT_MS);
    // Off the guard entry is still this page; one more step is where they meant to go.
    h.back();
  }
  /** Puts this guard back up, with a guard entry on top if the current entry has none (Next's replaceState can drop the flag). */
  function restore() {
    leaving = false;
    attach();
    if (history && historyArmed && !isGuardEntry(history.state) && addressOf(win.location.href) === addressOf(guardHref)) {
      pushGuardEntry(history);
    }
  }
  function clearBackWait() {
    if (backWait !== null) clearTimeout(backWait);
    backWait = null;
    win.removeEventListener("popstate", onBackLanded, { capture: true });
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
    if (phase === "gone") return;
    clearBackWait();
    detach();
    phase = "gone";
    disarmedGuards.delete(handle);
    if (!history || !historyArmed || leaving || why !== "cleared") return;
    if (!isGuardEntry(history.state) || addressOf(win.location.href) !== addressOf(guardHref)) return;
    consumeGuardEntry(history);
  }

  const handle: GuardHandle = {
    ask: () => win.confirm(message),
    // For a leave the app makes: the history is left as it is.
    disarm: () => {
      leaving = true;
      detach();
    },
    rearm: () => {
      if (phase === "off") restore();
    },
  };

  attach();
  if (history) {
    const pending = consumingEntry.get(history);
    if (pending) pending.then = armHistory;
    else armHistory();
  }
  return remove;
}
