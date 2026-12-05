import { afterEach, describe, expect, it, vi } from "vitest";

import {
  BULK_LEAVE_MESSAGE,
  CREATE_LEAVE_MESSAGE,
  UPLOAD_LINK_LEAVE_MESSAGE,
  bulkLeaveLevel,
  confirmLeaveIfUnsent,
  createHasUnsentWork,
  createLeaveLevel,
  installLeaveGuard as putUpGuard,
  leavingLinkHref,
  rearmLeaveGuards,
  SETTINGS_INVITE_LEAVE_MESSAGE,
  SETTINGS_LEAVE_MESSAGE,
  dropLeaveGuards,
} from "./leaveWarning";

// Guards are listed for confirmLeaveIfUnsent, so every one a test puts up comes
// down after it, as the page's own cleanup would.
const removers: (() => void)[] = [];
const installLeaveGuard: typeof putUpGuard = (...args) => {
  const remove = putUpGuard(...args);
  removers.push(remove);
  return remove;
};
afterEach(() => {
  for (const remove of removers.splice(0)) remove();
});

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

// R72 publishing-flow L2, pages-a L1: a running send kept nothing up, so a
// close, reload, sign-out or workspace switch mid-send lost the rest unasked.
// While a send runs the close question stays ("close"); in-app links don't ask,
// since the send carries on after an in-app navigation (R62).
describe("Create: the leave level", () => {
  it("no work: none", () => {
    expect(createLeaveLevel(emptyCreate)).toBe("none");
    expect(createLeaveLevel({ ...emptyCreate, sending: true })).toBe("none");
  });

  it("work, not sending: all", () => {
    expect(createLeaveLevel({ ...emptyCreate, caption: "Surf" })).toBe("all");
    expect(createLeaveLevel({ ...emptyCreate, hasFile: true })).toBe("all");
  });

  it("work while sending: close", () => {
    expect(createLeaveLevel({ hasFile: true, caption: "Surf", overrides: null, sending: true })).toBe("close");
  });
});

describe("Add many: the leave level", () => {
  it("items in the batch: all", () => {
    expect(bulkLeaveLevel({ unsentCount: 2, sending: false })).toBe("all");
  });

  it("no items, or every item created: none, sending or not", () => {
    expect(bulkLeaveLevel({ unsentCount: 0, sending: false })).toBe("none");
    expect(bulkLeaveLevel({ unsentCount: 0, sending: true })).toBe("none");
  });

  it("while the batch sends with items left: close", () => {
    expect(bulkLeaveLevel({ unsentCount: 3, sending: true })).toBe("close");
  });
});

describe("the two questions", () => {
  it("say what is lost", () => {
    expect(CREATE_LEAVE_MESSAGE).toBe("Leave this page? Your post isn't sent yet, and what you've added will be lost.");
    expect(BULK_LEAVE_MESSAGE).toBe("Leave this page? Your posts aren't sent yet, and what you've added will be lost.");
  });

  it("/u says it in the client's words (R72 client-journey L4)", () => {
    expect(UPLOAD_LINK_LEAVE_MESSAGE).toBe("Your files are still being sent. If you leave now, the rest won't arrive.");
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

  // R72 pages-a L2: OK on a same-path link took the guard down, and Next kept
  // the page (and its work) mounted, so the guard never came back.
  it("a link to this same path with another query: not a leave", () => {
    expect(leavingLinkHref(click(el("A", { href: "/posts/bulk" })), "https://vibesocials.wtf/posts/bulk?media=m-1")).toBeNull();
    expect(leavingLinkHref(click(el("A", { href: "/posts/new" })), "https://vibesocials.wtf/posts/new?mediaItemId=m-1")).toBeNull();
    expect(leavingLinkHref(click(el("A", { href: "/posts/new?shared=1" })), HERE)).toBeNull();
  });

  it("a different path still leaves, query or not", () => {
    expect(leavingLinkHref(click(el("A", { href: "/posts/bulk" })), "https://vibesocials.wtf/posts/new?mediaItemId=m-1")).toBe(
      "https://vibesocials.wtf/posts/bulk",
    );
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

  it("a same-path link with another query: no question, and the guard stays up", () => {
    const t = fakeTargets(true);
    t.win.location.href = "https://vibesocials.wtf/posts/bulk?media=m-1";
    installLeaveGuard(t.win, t.doc, BULK_LEAVE_MESSAGE);
    const event = click(el("A", { href: "/posts/bulk" }));
    t.docListeners.get("click")!.fn(event);
    expect(t.confirm).not.toHaveBeenCalled();
    expect(t.winListeners.has("beforeunload")).toBe(true);
    expect(t.docListeners.has("click")).toBe(true);
  });

  it("the close level: beforeunload only, no link question, and the app's own leave still asks", () => {
    const t = fakeTargets(false);
    installLeaveGuard(t.win, t.doc, CREATE_LEAVE_MESSAGE, "close");
    expect(t.winListeners.has("beforeunload")).toBe(true);
    expect(t.docListeners.has("click")).toBe(false);
    expect(confirmLeaveIfUnsent()).toBe(false);
    expect(t.confirm).toHaveBeenCalledWith(CREATE_LEAVE_MESSAGE);
  });

  it("the close level, OK on the app's own leave: down, and put back by rearm", () => {
    const t = fakeTargets(true);
    const remove = installLeaveGuard(t.win, t.doc, BULK_LEAVE_MESSAGE, "close");
    expect(confirmLeaveIfUnsent()).toBe(true);
    expect(t.winListeners.size).toBe(0);
    rearmLeaveGuards();
    expect(t.winListeners.has("beforeunload")).toBe(true);
    expect(t.docListeners.size).toBe(0);
    remove();
    expect(t.winListeners.size).toBe(0);
  });

  it("removing the guard removes both listeners", () => {
    const t = fakeTargets(false);
    const remove = installLeaveGuard(t.win, t.doc, CREATE_LEAVE_MESSAGE);
    remove();
    expect(t.winListeners.size).toBe(0);
    expect(t.docListeners.size).toBe(0);
  });
});

// --- leaving by the app's own full load ------------------------------------
// 2026-12-01: the account menu switches workspace, makes a new one or signs out
// first and loads the page after, so beforeunload asked too late: Cancel kept a
// Create page whose session already belonged to another workspace. The menu
// asks first through confirmLeaveIfUnsent, and puts the guard back through
// rearmLeaveGuards when that request fails.

describe("confirmLeaveIfUnsent", () => {
  it("no guard installed: yes, without asking", () => {
    const t = fakeTargets(false);
    expect(confirmLeaveIfUnsent()).toBe(true);
    expect(t.confirm).not.toHaveBeenCalled();
  });

  it("work, Cancel: no, and the guard stays as it was", () => {
    const t = fakeTargets(false);
    installLeaveGuard(t.win, t.doc, BULK_LEAVE_MESSAGE);
    expect(confirmLeaveIfUnsent()).toBe(false);
    expect(t.confirm).toHaveBeenCalledWith(BULK_LEAVE_MESSAGE);
    expect(t.winListeners.has("beforeunload")).toBe(true);
    expect(t.docListeners.has("click")).toBe(true);
  });

  it("work, OK: yes, and the guard is off, so the load that follows asks nothing", () => {
    const t = fakeTargets(true);
    const remove = installLeaveGuard(t.win, t.doc, CREATE_LEAVE_MESSAGE);
    expect(confirmLeaveIfUnsent()).toBe(true);
    expect(t.confirm).toHaveBeenCalledTimes(1);
    expect(t.winListeners.size).toBe(0);
    expect(t.docListeners.size).toBe(0);
    // The page's own cleanup later changes nothing, and a second ask is a plain yes.
    remove();
    expect(confirmLeaveIfUnsent()).toBe(true);
    expect(t.confirm).toHaveBeenCalledTimes(1);
  });

  it("a guard installed and then removed (a send): yes, without asking", () => {
    const t = fakeTargets(false);
    const remove = installLeaveGuard(t.win, t.doc, CREATE_LEAVE_MESSAGE);
    remove();
    expect(confirmLeaveIfUnsent()).toBe(true);
    expect(t.confirm).not.toHaveBeenCalled();
  });
});

describe("rearmLeaveGuards", () => {
  it("puts back exactly the guards confirmLeaveIfUnsent took down, asking nothing", () => {
    const t = fakeTargets(true);
    const remove = installLeaveGuard(t.win, t.doc, BULK_LEAVE_MESSAGE);
    expect(confirmLeaveIfUnsent()).toBe(true);
    rearmLeaveGuards();
    expect(t.confirm).toHaveBeenCalledTimes(1);
    expect(t.winListeners.has("beforeunload")).toBe(true);
    expect(t.docListeners.get("click")?.capture).toBe(true);
    // The same message on a link.
    t.confirm.mockReturnValue(false);
    const event = click(el("A", { href: "/queue" }));
    t.docListeners.get("click")!.fn(event);
    expect(t.confirm).toHaveBeenLastCalledWith(BULK_LEAVE_MESSAGE);
    expect(event.preventDefault).toHaveBeenCalled();
    // The page still owns it: its cleanup takes it all down.
    remove();
    expect(t.winListeners.size).toBe(0);
    expect(t.docListeners.size).toBe(0);
  });

  it("a guard its page removed in the meantime stays down; with nothing taken down it does nothing", () => {
    const t = fakeTargets(true);
    const remove = installLeaveGuard(t.win, t.doc, CREATE_LEAVE_MESSAGE);
    expect(confirmLeaveIfUnsent()).toBe(true);
    remove();
    rearmLeaveGuards();
    expect(t.winListeners.size).toBe(0);
    rearmLeaveGuards();
    expect(t.winListeners.size).toBe(0);
  });

  it("after a re-arm, a second confirmLeaveIfUnsent asks again", () => {
    const t = fakeTargets(true);
    installLeaveGuard(t.win, t.doc, CREATE_LEAVE_MESSAGE);
    confirmLeaveIfUnsent();
    rearmLeaveGuards();
    t.confirm.mockReturnValue(false);
    expect(confirmLeaveIfUnsent()).toBe(false);
    expect(t.confirm).toHaveBeenCalledTimes(2);
  });
});

// R100-P: Settings puts up one guard per form with unsaved changes, so a page
// can hold several. A link click is one question, whatever the count.
describe("several guards on one page (Settings)", () => {
  function sharedTargets(confirmAnswer: boolean) {
    const winListeners: Array<[string, unknown]> = [];
    const clickListeners: Array<(event: unknown) => void> = [];
    const confirm = vi.fn(() => confirmAnswer);
    const win = {
      location: { href: "https://vibesocials.wtf/settings" },
      confirm,
      addEventListener: (type: string, fn: unknown) => winListeners.push([type, fn]),
      removeEventListener: (type: string, fn: unknown) => {
        const at = winListeners.findIndex(([t, f]) => t === type && f === fn);
        if (at >= 0) winListeners.splice(at, 1);
      },
    };
    const doc = {
      addEventListener: (_type: string, fn: (event: unknown) => void) => clickListeners.push(fn),
      removeEventListener: (_type: string, fn: unknown) => {
        const at = clickListeners.indexOf(fn as (event: unknown) => void);
        if (at >= 0) clickListeners.splice(at, 1);
      },
    };
    /** As the browser runs a document's listeners: in order, until one stops the rest. */
    const dispatch = (event: ReturnType<typeof click>) => {
      let stopped = false;
      event.stopImmediatePropagation.mockImplementation(() => {
        stopped = true;
      });
      for (const fn of [...clickListeners]) {
        if (stopped) break;
        // A listener removed during the dispatch is not called (DOM spec).
        if (!clickListeners.includes(fn)) continue;
        fn(event);
      }
    };
    return {
      win: win as unknown as Parameters<typeof installLeaveGuard>[0],
      doc: doc as unknown as Parameters<typeof installLeaveGuard>[1],
      winListeners,
      clickListeners,
      confirm,
      dispatch,
    };
  }

  // R100-P fix round: each guard says what it holds; only an invite-link guard names the link.
  it("the Settings questions say what is lost", () => {
    expect(SETTINGS_LEAVE_MESSAGE).toBe("Leave this page? You have changes in Settings that aren't saved.");
    expect(SETTINGS_INVITE_LEAVE_MESSAGE).toBe(
      "Leave this page? The new invite link shown here hasn't been copied, and it can't be shown again.",
    );
  });

  it("OK on a link: asked once, and every guard comes down, so the load asks nothing more", () => {
    const t = sharedTargets(true);
    installLeaveGuard(t.win, t.doc, SETTINGS_LEAVE_MESSAGE);
    installLeaveGuard(t.win, t.doc, SETTINGS_LEAVE_MESSAGE);
    t.dispatch(click(el("A", { href: "/queue" })));
    expect(t.confirm).toHaveBeenCalledTimes(1);
    expect(t.winListeners).toHaveLength(0);
    expect(t.clickListeners).toHaveLength(0);
  });

  it("Cancel on a link: asked once, and both guards stay up", () => {
    const t = sharedTargets(false);
    installLeaveGuard(t.win, t.doc, SETTINGS_LEAVE_MESSAGE);
    installLeaveGuard(t.win, t.doc, SETTINGS_LEAVE_MESSAGE);
    const event = click(el("A", { href: "/queue" }));
    t.dispatch(event);
    expect(t.confirm).toHaveBeenCalledTimes(1);
    expect(event.preventDefault).toHaveBeenCalled();
    expect(t.winListeners).toHaveLength(2);
    expect(t.clickListeners).toHaveLength(2);
  });
});

// R100-P: Settings' own full loads after a change already made (leave or
// delete the workspace, delete the account, a changed password's sign-out):
// the change is done, so the page goes without a question that Cancel could
// only answer with a page of a workspace or account that is gone.
describe("dropLeaveGuards", () => {
  it("takes every guard down without asking, and rearm does not put them back", () => {
    const t = fakeTargets(false);
    installLeaveGuard(t.win, t.doc, SETTINGS_LEAVE_MESSAGE);
    dropLeaveGuards();
    expect(t.confirm).not.toHaveBeenCalled();
    expect(t.winListeners.size).toBe(0);
    expect(t.docListeners.size).toBe(0);
    rearmLeaveGuards();
    expect(t.winListeners.size).toBe(0);
    expect(confirmLeaveIfUnsent()).toBe(true);
    expect(t.confirm).not.toHaveBeenCalled();
  });
});
