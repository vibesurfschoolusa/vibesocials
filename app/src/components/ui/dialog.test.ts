import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it, vi } from "vitest";

import { NoAnswerError } from "@/lib/requestNoAnswer";

import {
  CONFIRM_FAILED_MESSAGE,
  CONFIRM_NOTHING_SENT_MESSAGE,
  CONFIRM_UNREACHABLE_MESSAGE,
  ConfirmFailureShown,
  confirmFailureText,
  keepAtLeftEdge,
} from "./dialog";

/**
 * Live check 2026-11-14: Add many's "Choose from Media" listed a real library
 * taller than the window, and the dialog grew past both edges (top -202 px,
 * bottom 1057 px in an 855 px window): its title and its Add button could not
 * be reached. Every dialog now fits the window; its body scrolls while the
 * header and footer stay in view, and a dialog laid out differently scrolls as
 * a whole. The panel renders into a portal, so the rule is read from source.
 */
const source = readFileSync(fileURLToPath(new URL("./dialog.tsx", import.meta.url)), "utf8");

function classesOf(marker: string): string {
  const at = source.indexOf(marker);
  expect(at).toBeGreaterThan(-1);
  const classNameAt = source.indexOf("className", at);
  const cls = source.slice(classNameAt).match(/"([^"]*)"/);
  return cls ? cls[1] : "";
}

describe("Dialog layout", () => {
  it("the panel never grows past the window and can scroll as a whole", () => {
    const panel = classesOf("ref={panelRef}");
    for (const cls of ["flex", "flex-col", "max-h-[calc(100dvh-2rem)]", "overflow-y-auto"]) {
      expect(panel.split(/\s+/)).toContain(cls);
    }
  });

  // R79, seen live with the Grammarly extension: elements an extension injects
  // beside a text field made the panel 28 px wider than its box; it then
  // scrolled sideways and cut off its left edge. Neither scroller may move
  // sideways, whatever is injected into it.
  it("the panel and the body never scroll sideways", () => {
    expect(classesOf("ref={panelRef}").split(/\s+/)).toContain("overflow-x-hidden");
    expect(classesOf("function DialogBody").split(/\s+/)).toContain("overflow-x-hidden");
    expect(source).toContain("onScroll={keepAtLeftEdge}");
  });

  it("keepAtLeftEdge puts a sideways-scrolled box back, and leaves vertical scroll alone", () => {
    const box = { scrollLeft: 28, scrollTop: 140 };
    keepAtLeftEdge({ currentTarget: box } as never);
    expect(box).toEqual({ scrollLeft: 0, scrollTop: 140 });
    const still = { scrollLeft: 0, scrollTop: 9 };
    keepAtLeftEdge({ currentTarget: still } as never);
    expect(still).toEqual({ scrollLeft: 0, scrollTop: 9 });
  });

  it("the body is the part that scrolls, so the title and the buttons stay in view", () => {
    const body = classesOf("function DialogBody");
    for (const cls of ["min-h-0", "overflow-y-auto"]) {
      expect(body.split(/\s+/)).toContain(cls);
    }
  });

  it("the header and footer do not shrink", () => {
    expect(classesOf("function DialogHeader").split(/\s+/)).toContain("shrink-0");
    expect(classesOf("function DialogFooter").split(/\s+/)).toContain("shrink-0");
  });
});

/**
 * R2-client-journey M1 review: the Queue's cancel and delete dialogs keep
 * Confirm disabled while they look up the other half of a Feed and Story post.
 * The dialog renders into a portal, so the prop is read from source.
 */
describe("ConfirmDialog confirmDisabled", () => {
  const confirmDialog = source.slice(source.indexOf("export interface ConfirmDialogProps"));

  it("is an optional prop that defaults to false, so other callers are unchanged", () => {
    expect(confirmDialog).toMatch(/confirmDisabled\?: boolean;/);
    expect(confirmDialog).toMatch(/confirmDisabled = false,/);
  });

  it("disables only the confirm button", () => {
    expect(confirmDialog).toMatch(/<Button variant=\{confirmVariant\} onClick=\{handleConfirm\} loading=\{busy\} disabled=\{confirmDisabled\}>/);
    expect(confirmDialog).toMatch(/<Button variant="outline" onClick=\{\(\) => onOpenChange\(false\)\} disabled=\{busy\}>/);
  });
});

/**
 * R25 new-customer L1 / publishing-flow L2: ConfirmDialog swallowed a thrown
 * error, so a Team or Queue confirm whose request never left said nothing. One
 * contract now: an onConfirm that already told the person throws
 * ConfirmFailureShown, which the dialog ignores; anything else the dialog says
 * itself, in the dialog, so a failure is never silent and never shown twice.
 */
describe("ConfirmDialog failures", () => {
  it("a failure the caller already showed is not shown again", () => {
    expect(confirmFailureText(new ConfirmFailureShown("REMOVE_FAILED"))).toBeNull();
    expect(new ConfirmFailureShown("REMOVE_FAILED")).toBeInstanceOf(Error);
  });

  // R28 NN2: the request may have reached the server before the answer was lost.
  it("a request that got no answer (lib/requestNoAnswer): it may have gone through, reload to see", () => {
    expect(confirmFailureText(new NoAnswerError(new TypeError("Failed to fetch")))).toBe(CONFIRM_UNREACHABLE_MESSAGE);
    expect(CONFIRM_UNREACHABLE_MESSAGE).toBe(
      "Vibe Socials' answer didn't reach you, so this may have gone through. If your connection dropped, reconnect first. Then reload the page to see.",
    );
  });

  it("only a browser offline at the press says nothing was sent, whatever the caller's wording", () => {
    const lost = new NoAnswerError(new TypeError("Failed to fetch"));
    expect(confirmFailureText(lost, undefined, false)).toBe(CONFIRM_NOTHING_SENT_MESSAGE);
    expect(confirmFailureText(lost, "Check Activity.", false)).toBe(CONFIRM_NOTHING_SENT_MESSAGE);
    expect(CONFIRM_NOTHING_SENT_MESSAGE).toBe("You're offline, so nothing was sent. Reconnect, then try again.");
    // Online at the press, or not known: the answer may have been lost on the way back.
    expect(confirmFailureText(lost, undefined, true)).toBe(CONFIRM_UNREACHABLE_MESSAGE);
    // A server's answer is never "nothing was sent".
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(confirmFailureText(new Error("X"), undefined, false)).toBe(CONFIRM_FAILED_MESSAGE);
    log.mockRestore();
  });

  it("the dialog reads navigator.onLine at the press, before the request", () => {
    const handler = confirmDialog.slice(confirmDialog.indexOf("const handleConfirm"));
    const readAt = handler.indexOf("navigator.onLine");
    expect(readAt).toBeGreaterThan(-1);
    expect(readAt).toBeLessThan(handler.indexOf("await onConfirm()"));
    expect(handler).toMatch(/confirmFailureText\(error, unreachableText, onLineAtPress\)/);
  });

  it("a caller can word the unreachable case itself (Queue's Publish)", () => {
    expect(confirmFailureText(new NoAnswerError(new TypeError("Load failed")), "Check Activity.")).toBe("Check Activity.");
  });

  it("a coding TypeError is not 'couldn't reach': the plain sentence, and it is logged", () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const coding = new TypeError("Cannot read properties of undefined (reading 'id')");
    expect(confirmFailureText(coding)).toBe(CONFIRM_FAILED_MESSAGE);
    expect(log).toHaveBeenCalledWith(expect.any(String), coding);
    log.mockRestore();
  });

  it("anything else: a plain sentence, never the raw error, and logged", () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    for (const error of [new Error("REMOVE_FAILED"), new TypeError("Failed to fetch"), "oops", null, undefined]) {
      expect(confirmFailureText(error)).toBe(CONFIRM_FAILED_MESSAGE);
    }
    expect(log).toHaveBeenCalledTimes(5);
    // Lead review (R28 NN2): it can't know nothing changed.
    expect(CONFIRM_FAILED_MESSAGE).toBe("Something went wrong. Reload the page to see whether it went through.");
    log.mockRestore();
  });

  it("an already-shown failure and a request with no answer are not logged", () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    confirmFailureText(new ConfirmFailureShown("X"));
    confirmFailureText(new NoAnswerError(new TypeError("Failed to fetch")));
    expect(log).not.toHaveBeenCalled();
    log.mockRestore();
  });

  const confirmDialog = source.slice(source.indexOf("export function ConfirmDialog"));

  it("the dialog shows its sentence in itself, as an alert, and stays open", () => {
    expect(confirmDialog).toMatch(/confirmFailureText\(error, unreachableText, onLineAtPress\)/);
    expect(confirmDialog).toMatch(/role="alert"/);
    expect(confirmDialog).not.toMatch(/catch \{/);
  });

  it("takes the unreachable wording as an optional prop", () => {
    const props = source.slice(source.indexOf("export interface ConfirmDialogProps"), source.indexOf("export function ConfirmDialog"));
    expect(props).toMatch(/unreachableText\?: string;/);
  });
});

/**
 * Every ConfirmDialog caller follows the contract: a failure it already
 * toasted is thrown as ConfirmFailureShown, never a bare code like
 * "REMOVE_FAILED" or the error it caught (which the dialog would show again).
 */
describe("ConfirmDialog callers", () => {
  const callers = [
    "../../app/queue/queue-view.tsx",
    "../connect-link-section.tsx",
    "../connection-actions.tsx",
    "../media-library.tsx",
    "../team-section.tsx",
    "../../app/reviews/reviews-view.tsx",
  ];
  for (const path of callers) {
    it(`${path} throws ConfirmFailureShown after it has told the person`, () => {
      const caller = readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf8");
      expect(caller).not.toMatch(/throw new Error\("[A-Z_]+"\)/);
      // A rethrow right after its own toast would be shown twice.
      expect(caller).not.toMatch(/toast\.error\([^;]*\);\s*throw (err|error);/);
      expect(caller).toMatch(/ConfirmFailureShown/);
    });
  }

  // KK3 follow-up: the dialog only says "couldn't reach" for a request that got
  // no answer, so the confirm handlers' requests go through fetchOrNoAnswer.
  for (const [path, handlers] of [
    ["../../app/queue/queue-view.tsx", ["confirmCancel", "confirmDelete", "confirmPublish", "makeLink", "turnOff"]],
    ["../team-section.tsx", ["handleLeave", "revokeInvite", "confirmRemove", "confirmPromote", "confirmDemote"]],
    ["../media-library.tsx", ["makeLink", "turnOff"]],
  ] as const) {
    it(`${path}: ${handlers.join(", ")} send through fetchOrNoAnswer`, () => {
      const caller = readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf8");
      for (const handler of handlers) {
        let at = caller.indexOf(`const ${handler} = useCallback`);
        expect(at, handler).toBeGreaterThan(-1);
        while (at !== -1) {
          const body = caller.slice(at, caller.indexOf("}, [", at));
          // R27: sendActionRequest (lib/queueActions.ts) wraps fetchOrNoAnswer for a press that may have gone through.
          expect(body, handler).toMatch(/await (fetchOrNoAnswer|sendActionRequest)\(/);
          expect(body, handler).not.toMatch(/await fetch\(/);
          at = caller.indexOf(`const ${handler} = useCallback`, at + 1);
        }
      }
    });
  }

  // KK3 follow-up: Create link (no dialog) swallowed an offline failure.
  for (const path of ["../../app/queue/queue-view.tsx", "../media-library.tsx"]) {
    it(`${path}: Create link says a failure through the same texts`, () => {
      const caller = readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf8");
      const body = caller.slice(caller.indexOf("async function handleCreate("), caller.indexOf("async function copyUrl()"));
      // R28 NN2: with the link's own may-have-been-made sentence.
      expect(body).toMatch(/catch \(error\) \{\s+const text = confirmFailureText\(error, [A-Z_]+_LINK_MAYBE_MADE_MESSAGE\);\s+if \(text\) toast\.error\(text\);/);
    });
  }
});

/**
 * R26 new-customer L6: the failures outside the dialogs (Team rename and the
 * invite link, the account menu's switch and New workspace) said only
 * "Couldn't ..." offline. They send through fetchOrNoAnswer and say a failure
 * through the dialogs' texts, as Create link does.
 */
describe("requests outside the dialogs", () => {
  const read = (path: string) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf8");
  // R27 MM3: a create that may have gone through words the no-answer case itself.
  const failureSaid = /catch \(error\) \{\s+const text = confirmFailureText\(error(, [A-Z_]+)?\);\s+if \(text\) toast\.error\(text\);/;

  for (const [path, start, end] of [
    ["../team-section.tsx", "const handleSaveName = useCallback", "}, ["],
    ["../team-section.tsx", "const createInvite = useCallback", "}, ["],
    ["../shell/account-menu.tsx", "async function handleSwitch(", "async function handleCreateWorkspace("],
    ["../shell/account-menu.tsx", "async function handleCreateWorkspace(", "const initials ="],
  ] as const) {
    it(`${path} ${start}: fetchOrNoAnswer, and the dialogs' sentences`, () => {
      const caller = read(path);
      const at = caller.indexOf(start);
      expect(at).toBeGreaterThan(-1);
      const body = caller.slice(at, caller.indexOf(end, at + start.length));
      expect(body).toMatch(/await fetchOrNoAnswer\(/);
      expect(body).not.toMatch(/await fetch\(/);
      expect(body).toMatch(failureSaid);
    });
  }
});

/**
 * R27 MM3: the fallback logic lives in lib/focusAfter.ts (its tests are there),
 * so a press outside a dialog uses the same rule. The Dialog only calls it.
 */
describe("Dialog focus on close", () => {
  const dialog = source.slice(source.indexOf("export function Dialog("), source.indexOf("export const DialogHeader"));

  it("records the fallbacks at open and restores through them on close", () => {
    expect(dialog).toContain("fallbacks.current = focusFallbacks(previouslyFocused.current);");
    expect(dialog).toContain("restoreFocus(previouslyFocused.current, fallbacks.current);");
    expect(dialog).toContain("watchFocusAfterClose(previouslyFocused.current, fallbacks.current);");
    expect(dialog).not.toContain("previouslyFocused.current?.focus();");
  });

  it("takes them from lib/focusAfter and keeps no copy of its own", () => {
    expect(source).toMatch(/import \{ focusFallbacks, restoreFocus, watchFocusAfterClose \} from "@\/lib\/focusAfter";/);
    expect(source).not.toMatch(/function (focusFallbacks|restoreFocus|watchFocusAfterClose|headingsIn|firstFocusableIn)\(/);
  });
});

// R96-K 3: when the focused control inside a dialog goes, the focus keeper
// moves focus to the dialog's title, which can take it from script only.
describe("DialogTitle", () => {
  it("can take focus from script, and is not a Tab stop", () => {
    const title = source.slice(source.indexOf("function DialogTitle"), source.indexOf("export const DialogDescription"));
    expect(title).toContain("tabIndex={-1}");
  });
});

// R111 "names" polish: a long workspace name wraps the title onto two lines,
// and leading-none made the lines touch.
describe("DialogTitle line height", () => {
  it("uses a normal line height, not leading-none", () => {
    const title = classesOf("id={titleId}");
    expect(title.split(/\s+/)).not.toContain("leading-none");
    expect(title.split(/\s+/)).toContain("leading-snug");
  });
});
