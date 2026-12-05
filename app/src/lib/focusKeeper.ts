import {
  focusFallbacks,
  focusFirstOf,
  isHiddenElement,
  isMainLandmark,
  isPageRoot,
  isWatchedForFocus,
} from "./focusAfter";

/**
 * R28 NN1: one page-wide keeper so keyboard focus never drops to the page body
 * when a press removes, disables, hides or moves its own control (Activity's
 * Retry, Add many's rows, Create's photos, a form swapped for its success
 * line). Round after round these were found and fixed site by site with
 * focusAfterPress; the keeper cures the class for every page, new ones too.
 *
 * The rule, kept narrow so it never fights the person:
 * - It follows the last control focused inside the page's main landmark
 *   (focusin), with the fallbacks focusAfter.ts records: the next row's
 *   control, the previous row's, then the headings above. They are read again
 *   when that control is pressed (pointerdown, keydown).
 * - It acts only on a DOM change that touches that control (removed, moved, or
 *   it or a section around it disabled, hidden or made inert), only while focus
 *   is on the body, and never while a dialog is open.
 * - R96-K 3: a control inside an open dialog is followed too. When it goes
 *   while the dialog stays, focus moves to the dialog's title (DialogTitle,
 *   tabIndex -1), else its first control. A dialog that closed puts focus back
 *   itself.
 * - Still on the page and usable (a keyed item React moved): focus it again.
 *   Otherwise: the first fallback still usable. Never with a scroll.
 * - It stands aside for a control a focusAfterPress or Dialog watch, or
 *   useRetryFocus (keeperStandAside), looks after (their target wins), and
 *   for a control outside main and outside a dialog (a toast, the sidebar).
 * - A pointerdown outside the control (a click into the page on purpose) ends
 *   the watch until another control takes focus.
 * - Lead review: never on a navigation (the address changed since the
 *   control took focus or was pressed, or the whole page content went), and
 *   the fallbacks stop at the page's own root, so a banner's "Resend email"
 *   is never chosen.
 */

/**
 * R40 pages L1: elements whose drop a hook on the page looks after itself
 * (useRetryFocus: the pressed Try again and the loading line). Their effect
 * runs after the keeper's observer, so the keeper stands aside, as it does
 * for a focusAfterPress watch. A count, so two holds on one element are safe.
 */
const standingAside = new Map<HTMLElement, number>();

/** The keeper leaves `element`'s drop alone until the returned function is called. */
export function keeperStandAside(element: HTMLElement): () => void {
  standingAside.set(element, (standingAside.get(element) ?? 0) + 1);
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    const left = (standingAside.get(element) ?? 1) - 1;
    if (left > 0) standingAside.set(element, left);
    else standingAside.delete(element);
  };
}

/** What the keeper needs from the browser; tests pass a fake one. */
export interface KeeperEnv {
  doc: Pick<Document, "activeElement" | "body" | "addEventListener" | "removeEventListener" | "querySelector"> & {
    location?: { pathname: string } | null;
  };
  MutationObserver: typeof MutationObserver;
}

const OBSERVED_ATTRIBUTES = ["disabled", "aria-hidden", "inert", "hidden"];

/**
 * A dialog has its own focus trap and restore; the keeper waits it out. The
 * shared Dialog is marked data-modal-dialog (R96-K: it has no aria-modal); the
 * mobile drawer is still aria-modal.
 */
const OPEN_DIALOG = '[data-modal-dialog], [role="dialog"][aria-modal="true"], [role="alertdialog"], dialog[open]';

function isDialog(element: Element): boolean {
  const role = element.getAttribute("role");
  return role === "dialog" || role === "alertdialog" || element.tagName === "DIALOG";
}

function selfOrAncestor(element: Element, matches: (element: Element) => boolean): boolean {
  for (let at: Element | null = element; at; at = at.parentElement) if (matches(at)) return true;
  return false;
}

/** The dialog around `element`, if any. */
function dialogOf(element: Element): Element | null {
  for (let at: Element | null = element; at; at = at.parentElement) if (isDialog(at)) return at;
  return null;
}

/** What the Dialog's focus trap counts as a control, read from attributes (no layout needed). */
function isControl(element: Element): boolean {
  const tabindex = element.getAttribute("tabindex");
  if (tabindex !== null) return tabindex !== "-1";
  if (["BUTTON", "INPUT", "SELECT", "TEXTAREA"].includes(element.tagName)) return !element.hasAttribute("disabled");
  return element.tagName === "A" && element.hasAttribute("href");
}

/** Where focus lands in a dialog that lost its focused control: its title, then its controls in order. */
function dialogLandings(dialog: Element): HTMLElement[] {
  const titleId = dialog.getAttribute("aria-labelledby");
  const title: HTMLElement[] = [];
  const controls: HTMLElement[] = [];
  const walk = (element: Element) => {
    if (isHiddenElement(element)) return;
    if (titleId && element.getAttribute("id") === titleId) title.push(element as HTMLElement);
    else if (isControl(element)) controls.push(element as HTMLElement);
    for (const child of Array.from(element.children)) walk(child);
  };
  for (const child of Array.from(dialog.children)) walk(child);
  return [...title, ...controls];
}

/** A surrounding <fieldset disabled> disables its controls (Add many's batch settings). */
function isDisabledFieldset(element: Element): boolean {
  return element.tagName === "FIELDSET" && element.hasAttribute("disabled");
}

/**
 * On the page, not disabled (itself or by a fieldset), not in a hidden,
 * aria-hidden or inert part, and drawn: a control hidden by CSS (hidden
 * md:inline) has no boxes.
 */
function isUsable(element: HTMLElement): boolean {
  return (
    element.isConnected &&
    !element.hasAttribute("disabled") &&
    !selfOrAncestor(element, isDisabledFieldset) &&
    !selfOrAncestor(element, isHiddenElement) &&
    (typeof element.getClientRects !== "function" || element.getClientRects().length > 0)
  );
}

/** The node that holds the page: the frame's page root, else the main landmark. */
function pageRootOf(element: HTMLElement): Element | null {
  for (let at: Element | null = element.parentElement; at; at = at.parentElement) if (isPageRoot(at)) return at;
  for (let at: Element | null = element.parentElement; at; at = at.parentElement) if (isMainLandmark(at)) return at;
  return null;
}

/** The whole page went: its root, or a direct child of the root holding the page. */
function removesPage(record: MutationRecord, root: Element | null): boolean {
  if (!root || record.type !== "childList" || record.removedNodes.length === 0) return false;
  return record.target === root || Array.from(record.removedNodes).some((node) => node.contains(root));
}

/** The keys that press a control; the fallbacks are read again only then. */
const PRESS_KEYS = new Set(["Enter", " "]);

/** Input types where Space is a press (a checkbox, a button), not a typed character. */
const PRESSABLE_INPUT_TYPES = new Set(["button", "checkbox", "color", "file", "image", "radio", "reset", "submit"]);

/** A box the person types in: Space there is text, not a press. */
function isTextField(element: Element): boolean {
  if (element.tagName === "TEXTAREA") return true;
  if (element.tagName === "INPUT") return !PRESSABLE_INPUT_TYPES.has((element.getAttribute("type") ?? "text").toLowerCase());
  const editable = element.getAttribute("contenteditable");
  return editable !== null && editable !== "false";
}

function isElement(target: unknown): target is HTMLElement {
  return typeof target === "object" && target !== null && typeof (target as Element).getAttribute === "function";
}

function touches(record: MutationRecord, element: HTMLElement): boolean {
  if (record.type === "childList") {
    return Array.from(record.removedNodes).some((node) => node === element || node.contains(element));
  }
  return record.target === element || record.target.contains(element);
}

function start({ doc, MutationObserver: Observer }: KeeperEnv): () => void {
  type Tracked = {
    element: HTMLElement;
    fallbacks: HTMLElement[];
    root: Element | null;
    dialog: Element | null;
    pathname?: string;
  };
  let tracked: Tracked | null = null;
  const pathname = () => doc.location?.pathname;
  const record = (element: HTMLElement): Tracked => {
    const dialog = dialogOf(element);
    return {
      element,
      fallbacks: dialog ? [] : focusFallbacks(element),
      root: dialog ? null : pageRootOf(element),
      dialog,
      pathname: pathname(),
    };
  };

  const onFocusIn = (event: Event) => {
    const target = event.target;
    tracked =
      isElement(target) && (selfOrAncestor(target, isDialog) || selfOrAncestor(target, isMainLandmark))
        ? record(target)
        : null;
  };

  const onPress = (event: Event) => {
    if (!tracked) return;
    const target = event.target;
    if (event.type === "pointerdown" && !(isElement(target) && tracked.element.contains(target))) {
      tracked = null;
      return;
    }
    // Lead review: only a press reads them again, not every key typed.
    if (event.type === "keydown") {
      const key = (event as KeyboardEvent).key;
      if (!PRESS_KEYS.has(key) || (key === " " && isTextField(tracked.element))) return;
    }
    if (isUsable(tracked.element)) tracked = record(tracked.element);
  };

  const observer = new Observer((records) => {
    if (!tracked) return;
    const { element, fallbacks, root, dialog } = tracked;
    if (!records.some((change) => touches(change, element))) return;
    // A navigation took the page away: the new page sets its own focus.
    if (pathname() !== tracked.pathname || records.some((change) => removesPage(change, root))) {
      tracked = null;
      return;
    }
    const active = doc.activeElement;
    if (active && active !== doc.body) return;
    // A dialog that closed restores focus itself; one still open keeps it inside.
    if (dialog && !dialog.isConnected) return;
    if (!dialog && doc.querySelector(OPEN_DIALOG)) return;
    if (isUsable(element)) {
      element.focus({ preventScroll: true });
      return;
    }
    if (isWatchedForFocus(element) || standingAside.has(element)) return;
    focusFirstOf(dialog ? dialogLandings(dialog) : fallbacks, isUsable, doc);
  });

  doc.addEventListener("focusin", onFocusIn, true);
  doc.addEventListener("pointerdown", onPress, true);
  doc.addEventListener("keydown", onPress, true);
  observer.observe(doc as unknown as Node, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: OBSERVED_ATTRIBUTES,
  });
  return () => {
    observer.disconnect();
    doc.removeEventListener("focusin", onFocusIn, true);
    doc.removeEventListener("pointerdown", onPress, true);
    doc.removeEventListener("keydown", onPress, true);
  };
}

let installed: { count: number; stop: () => void } | null = null;

/**
 * Starts the keeper for the page (the browser's document unless a test passes
 * its own) and returns the function that ends this mount of it. Mounted more
 * than once (the app shell and a page), it runs once and stops with the last.
 */
export function installFocusKeeper(env?: KeeperEnv): () => void {
  if (!installed) {
    const browser: KeeperEnv | undefined =
      env ??
      (typeof document === "undefined" || typeof MutationObserver === "undefined"
        ? undefined
        : { doc: document, MutationObserver });
    if (!browser) return () => {};
    installed = { count: 0, stop: start(browser) };
  }
  installed.count += 1;
  let ended = false;
  return () => {
    if (ended || !installed) return;
    ended = true;
    installed.count -= 1;
    if (installed.count === 0) {
      installed.stop();
      installed = null;
    }
  };
}
