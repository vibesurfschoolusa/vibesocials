import { describe, expect, it, vi } from "vitest";

import {
  BULK_LEAVE_MESSAGE,
  CREATE_LEAVE_MESSAGE,
  bulkHasUnsentWork,
  createHasUnsentWork,
  installLeaveGuard,
  leavingLinkHref,
} from "./leaveWarning";

/**
 * 2026-11-30: Create and Add many ask before a click, close or reload throws
 * away a post that hasn't been sent.
 */

const emptyCreate = { hasFile: false, caption: "", overrides: null, sending: false };

describe("Create: is there unsent work?", () => {
  it("empty page: no", () => {
    expect(createHasUnsentWork(emptyCreate)).toBe(false);
  });

  it("only spaces in the caption: no", () => {
    expect(createHasUnsentWork({ ...emptyCreate, caption: "   \n" })).toBe(false);
  });

  it("a caption typed: yes", () => {
    expect(createHasUnsentWork({ ...emptyCreate, caption: "Surf lesson today" })).toBe(true);
  });

  it("a platform's own caption typed: yes", () => {
    expect(createHasUnsentWork({ ...emptyCreate, overrides: { linkedin: "For LinkedIn" } })).toBe(true);
  });

  it("a file, photos or a Media item picked: yes", () => {
    expect(createHasUnsentWork({ ...emptyCreate, hasFile: true })).toBe(true);
  });

  it("after a successful send the form is reset: no", () => {
    // What the form holds once performSubmit has cleared it.
    expect(createHasUnsentWork({ hasFile: false, caption: "", overrides: null, sending: false })).toBe(false);
  });

  it("while sending: no (the send's own state handles it)", () => {
    expect(createHasUnsentWork({ hasFile: true, caption: "Surf", overrides: null, sending: true })).toBe(false);
  });
});

describe("Add many: is there unsent work?", () => {
  it("items in the batch: yes", () => {
    expect(bulkHasUnsentWork({ unsentCount: 2, sending: false })).toBe(true);
  });

  it("no items, or every item created: no", () => {
    expect(bulkHasUnsentWork({ unsentCount: 0, sending: false })).toBe(false);
  });

  it("while the batch sends: no", () => {
    expect(bulkHasUnsentWork({ unsentCount: 3, sending: true })).toBe(false);
  });
});

describe("the two questions", () => {
  it("say what is lost", () => {
    expect(CREATE_LEAVE_MESSAGE).toBe("Leave this page? Your post isn't sent yet, and what you've added will be lost.");
    expect(BULK_LEAVE_MESSAGE).toBe("Leave this page? Your posts aren't sent yet, and what you've added will be lost.");
  });
});

// --- the click guard -------------------------------------------------------

type Node = { nodeName: string; parentNode: Node | null; attrs: Record<string, string>; getAttribute(n: string): string | null };
function el(nodeName: string, attrs: Record<string, string> = {}, parent: Node | null = null): Node {
  return { nodeName, parentNode: parent, attrs, getAttribute: (n) => attrs[n] ?? null };
}
const HERE = "https://vibesocials.wtf/posts/new";

type Extra = { button?: number; ctrlKey?: boolean; metaKey?: boolean; shiftKey?: boolean; altKey?: boolean };
function click(target: unknown, extra: Extra = {}) {
  return {
    target,
    button: 0,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    altKey: false,
    defaultPrevented: false,
    ...extra,
    preventDefault: vi.fn(),
    stopPropagation: vi.fn(),
    stopImmediatePropagation: vi.fn(),
  };
}

describe("which clicks leave the page", () => {
  it("a same-origin link, also clicked on its icon inside", () => {
    const link = el("A", { href: "/queue" });
    expect(leavingLinkHref(click(link), HERE)).toBe("https://vibesocials.wtf/queue");
    expect(leavingLinkHref(click(el("svg", {}, el("SPAN", {}, link))), HERE)).toBe("https://vibesocials.wtf/queue");
  });

  it.each([
    ["ctrl", { ctrlKey: true }],
    ["meta", { metaKey: true }],
    ["shift", { shiftKey: true }],
    ["middle button", { button: 1 }],
  ] as [string, Extra][])("a %s click: never stopped", (_name, extra) => {
    expect(leavingLinkHref(click(el("A", { href: "/queue" }), extra), HERE)).toBeNull();
  });

  it('target="_blank": never stopped', () => {
    expect(leavingLinkHref(click(el("A", { href: "/queue", target: "_blank" })), HERE)).toBeNull();
  });

  it("a hash link, or a link to this same page: never stopped", () => {
    expect(leavingLinkHref(click(el("A", { href: "#caption" })), HERE)).toBeNull();
    expect(leavingLinkHref(click(el("A", { href: "/posts/new" })), HERE)).toBeNull();
    expect(leavingLinkHref(click(el("A", { href: "/posts/new#x" })), HERE)).toBeNull();
  });

  it("an external link: never stopped (the browser's own leave question covers it)", () => {
    expect(leavingLinkHref(click(el("A", { href: "https://example.com/" })), HERE)).toBeNull();
  });

  it("not a link: nothing", () => {
    expect(leavingLinkHref(click(el("BUTTON")), HERE)).toBeNull();
    expect(leavingLinkHref(click(el("A")), HERE)).toBeNull();
  });
});

function fakeTargets(confirmAnswer: boolean) {
  const winListeners = new Map<string, (event: unknown) => void>();
  const docListeners = new Map<string, { fn: (event: unknown) => void; capture: unknown }>();
  const confirm = vi.fn(() => confirmAnswer);
  const win = {
    location: { href: HERE },
    confirm,
    addEventListener: (type: string, fn: (event: unknown) => void) => winListeners.set(type, fn),
    removeEventListener: (type: string, fn: unknown) => {
      if (winListeners.get(type) === fn) winListeners.delete(type);
    },
  };
  const doc = {
    addEventListener: (type: string, fn: (event: unknown) => void, capture: unknown) => docListeners.set(type, { fn, capture }),
    removeEventListener: (type: string, fn: unknown) => {
      if (docListeners.get(type)?.fn === fn) docListeners.delete(type);
    },
  };
  return {
    win: win as unknown as Parameters<typeof installLeaveGuard>[0],
    doc: doc as unknown as Parameters<typeof installLeaveGuard>[1],
    winListeners,
    docListeners,
    confirm,
  };
}

describe("the installed guard", () => {
  it("a same-origin link: asks; Cancel stops the navigation", () => {
    const t = fakeTargets(false);
    installLeaveGuard(t.win, t.doc, CREATE_LEAVE_MESSAGE);
    expect(t.docListeners.get("click")?.capture).toBe(true);
    const event = click(el("A", { href: "/queue" }));
    t.docListeners.get("click")!.fn(event);
    expect(t.confirm).toHaveBeenCalledWith(CREATE_LEAVE_MESSAGE);
    expect(event.preventDefault).toHaveBeenCalled();
    expect(event.stopPropagation).toHaveBeenCalled();
  });

  it("OK lets it go, and the browser's close question is not asked a second time", () => {
    const t = fakeTargets(true);
    installLeaveGuard(t.win, t.doc, CREATE_LEAVE_MESSAGE);
    const event = click(el("A", { href: "/queue" }));
    t.docListeners.get("click")!.fn(event);
    expect(t.confirm).toHaveBeenCalledTimes(1);
    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(event.stopPropagation).not.toHaveBeenCalled();
    expect(t.winListeners.has("beforeunload")).toBe(false);
  });

  it("ctrl, meta, middle, _blank, hash and external clicks: never asks, never stops", () => {
    const t = fakeTargets(false);
    installLeaveGuard(t.win, t.doc, CREATE_LEAVE_MESSAGE);
    const events = [
      click(el("A", { href: "/queue" }), { ctrlKey: true }),
      click(el("A", { href: "/queue" }), { metaKey: true }),
      click(el("A", { href: "/queue" }), { button: 1 }),
      click(el("A", { href: "/queue", target: "_blank" })),
      click(el("A", { href: "#top" })),
      click(el("A", { href: "https://example.com/" })),
    ];
    for (const event of events) t.docListeners.get("click")!.fn(event);
    expect(t.confirm).not.toHaveBeenCalled();
    for (const event of events) expect(event.preventDefault).not.toHaveBeenCalled();
  });

  it("beforeunload asks the browser's own question", () => {
    const t = fakeTargets(false);
    installLeaveGuard(t.win, t.doc, CREATE_LEAVE_MESSAGE);
    const event = { preventDefault: vi.fn(), returnValue: undefined as unknown };
    t.winListeners.get("beforeunload")!(event);
    expect(event.preventDefault).toHaveBeenCalled();
    expect(event.returnValue).toBe("");
  });

  it("removing the guard removes both listeners", () => {
    const t = fakeTargets(false);
    const remove = installLeaveGuard(t.win, t.doc, CREATE_LEAVE_MESSAGE);
    remove();
    expect(t.winListeners.size).toBe(0);
    expect(t.docListeners.size).toBe(0);
  });
});
