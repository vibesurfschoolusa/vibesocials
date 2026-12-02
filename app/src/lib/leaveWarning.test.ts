import { afterEach, describe, expect, it, vi } from "vitest";

import {
  BULK_LEAVE_MESSAGE,
  CREATE_LEAVE_MESSAGE,
  bulkHasUnsentWork,
  confirmLeaveIfUnsent,
  createHasUnsentWork,
  installLeaveGuard as putUpGuard,
  leavingLinkHref,
  rearmLeaveGuards,
} from "./leaveWarning";

// Guards are listed for confirmLeaveIfUnsent, so every one a test puts up comes
// down after it, as the page's own cleanup would.
const removers: (() => void)[] = [];
const installLeaveGuard: typeof putUpGuard = (...args) => {
  const remove = putUpGuard(...args);
  removers.push(() => remove("unmount"));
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

// --- the Back button ---------------------------------------------------------
// 2026-12-01: Next handles Back on the client with popstate, so neither
// beforeunload nor the click guard sees it. A guard entry on top of the page's
// own entry turns Back into a popstate the guard can ask about.

type Listener = { fn: (event: unknown) => void; capture: boolean };
type Entry = { state: Record<string, unknown> | null; url: string };

/** A history stack with window listeners; back() lands its popstate after the current task, as browsers do. */
function fakeBrowser(confirmAnswers: boolean[] = [], opts: { firstEntry?: boolean } = {}) {
  const ROUTER_STATE = { __NA: true, __PRIVATE_NEXTJS_INTERNALS_TREE: ["", { children: ["posts"] }] };
  const PREVIOUS = "https://vibesocials.wtf/queue";
  const entries: Entry[] = [
    { state: { __NA: true }, url: PREVIOUS },
    { state: ROUTER_STATE, url: HERE },
  ];
  if (opts.firstEntry) entries.shift();
  let index = entries.length - 1;
  const listeners = new Map<string, Listener[]>();
  const confirm = vi.fn(() => confirmAnswers.shift() ?? false);
  const location = { href: HERE };
  // The popstates the app's own (non-capture) router listener got to see.
  const routerSaw: unknown[] = [];
  const queued: (() => void)[] = [];

  function firePopstate() {
    const event = {
      state: entries[index].state,
      stopped: false,
      stopImmediatePropagation() {
        this.stopped = true;
      },
    };
    // At the target, capture listeners run first, then the others in order.
    const all = [...(listeners.get("popstate") ?? [])];
    for (const l of [...all.filter((x) => x.capture), ...all.filter((x) => !x.capture)]) {
      if (event.stopped) break;
      l.fn(event);
    }
    if (!event.stopped) routerSaw.push(entries[index].state);
    return event;
  }
  function move(delta: number) {
    index = Math.max(0, Math.min(entries.length - 1, index + delta));
    location.href = entries[index].url;
  }
  function go(delta: number) {
    move(delta);
    return firePopstate();
  }

  const history = {
    get state() {
      return entries[index].state;
    },
    get length() {
      return entries.length;
    },
    pushState: vi.fn((state: Record<string, unknown> | null, _unused: string, url: string) => {
      entries.splice(index + 1);
      entries.push({ state, url });
      index = entries.length - 1;
      location.href = url;
    }),
    back: vi.fn(() => {
      queued.push(() => go(-1));
    }),
  };

  const win = {
    location,
    confirm,
    addEventListener: (type: string, fn: (event: unknown) => void, opts?: boolean | { capture?: boolean }) => {
      const capture = typeof opts === "boolean" ? opts : Boolean(opts?.capture);
      listeners.set(type, [...(listeners.get(type) ?? []), { fn, capture }]);
    },
    removeEventListener: (type: string, fn: unknown) => {
      listeners.set(
        type,
        (listeners.get(type) ?? []).filter((l) => l.fn !== fn),
      );
    },
  };
  const docListeners = new Set<unknown>();
  const doc = {
    addEventListener: (_type: string, fn: unknown) => docListeners.add(fn),
    removeEventListener: (_type: string, fn: unknown) => docListeners.delete(fn),
  };
  return {
    win: win as unknown as Parameters<typeof installLeaveGuard>[0],
    doc: doc as unknown as Parameters<typeof installLeaveGuard>[1],
    history: history as unknown as NonNullable<Parameters<typeof installLeaveGuard>[3]>,
    rawHistory: history,
    entries,
    index: () => index,
    location,
    confirm,
    listenerCount: (type: string) => (listeners.get(type) ?? []).length,
    docListeners,
    /** The person presses Back or Forward. */
    pressBack: () => go(-1),
    pressForward: () => go(1),
    /** A same-page #fragment link (Skip to content): a new entry with no state, and a popstate. */
    followFragment: (hash: string) => {
      entries.splice(index + 1);
      entries.push({ state: null, url: `${entries[index].url.split("#")[0]}${hash}` });
      index = entries.length - 1;
      location.href = entries[index].url;
      return firePopstate();
    },
    /** Next's replaceState on the current entry, which can drop keys it doesn't know. */
    replaceCurrentState: (state: Record<string, unknown> | null) => {
      entries[index].state = state;
    },
    /** Moves without a popstate, to set up a stack. */
    move,
    /** Runs the history moves the code asked for. */
    settle: () => {
      while (queued.length > 0) queued.shift()!();
    },
    routerSaw,
    ROUTER_STATE,
    PREVIOUS,
  };
}

describe("the Back button", () => {
  it("1. with work: one guard entry is pushed on the same address, keeping the router's keys", () => {
    const b = fakeBrowser();
    installLeaveGuard(b.win, b.doc, CREATE_LEAVE_MESSAGE, b.history);
    expect(b.rawHistory.pushState).toHaveBeenCalledTimes(1);
    expect(b.entries).toHaveLength(3);
    expect(b.location.href).toBe(HERE);
    expect(b.rawHistory.state).toMatchObject(b.ROUTER_STATE);
    expect(b.entries[1].state).toBe(b.ROUTER_STATE); // the page's own entry is left alone
  });

  it("2. installed again (a re-render) on the guard entry: no second push", () => {
    const b = fakeBrowser();
    installLeaveGuard(b.win, b.doc, CREATE_LEAVE_MESSAGE, b.history);
    installLeaveGuard(b.win, b.doc, CREATE_LEAVE_MESSAGE, b.history);
    expect(b.rawHistory.pushState).toHaveBeenCalledTimes(1);
  });

  it("3. Back, then Cancel: the guard entry is back, the guard stays, the app never sees the Back", () => {
    const b = fakeBrowser([false]);
    installLeaveGuard(b.win, b.doc, CREATE_LEAVE_MESSAGE, b.history);
    const event = b.pressBack();
    expect(b.confirm).toHaveBeenCalledWith(CREATE_LEAVE_MESSAGE);
    expect(event.stopped).toBe(true);
    expect(b.rawHistory.pushState).toHaveBeenCalledTimes(2);
    expect(b.index()).toBe(2);
    expect(b.location.href).toBe(HERE);
    expect(b.rawHistory.state).toMatchObject(b.ROUTER_STATE);
    expect(b.listenerCount("popstate")).toBe(1);
    expect(b.listenerCount("beforeunload")).toBe(1);
    expect(b.docListeners.size).toBe(1);
    expect(b.routerSaw).toHaveLength(0);
    // And it asks again the next time.
    b.pressBack();
    expect(b.confirm).toHaveBeenCalledTimes(2);
  });

  it("4. Back, then OK: every listener goes and one more back() reaches the previous page without a second question", () => {
    const b = fakeBrowser([true]);
    const remove = installLeaveGuard(b.win, b.doc, CREATE_LEAVE_MESSAGE, b.history);
    b.pressBack();
    expect(b.listenerCount("beforeunload")).toBe(0);
    expect(b.docListeners.size).toBe(0);
    expect(b.rawHistory.back).toHaveBeenCalledTimes(1);
    b.settle();
    // Fix round 1: one listener waits for that back() to land (see "no page to go back to"); then none.
    expect(b.listenerCount("popstate")).toBe(0);
    expect(b.location.href).toBe(b.PREVIOUS);
    expect(b.confirm).toHaveBeenCalledTimes(1);
    expect(b.routerSaw).toEqual([{ __NA: true }]); // the app routes to the previous page
    // The page unmounting afterwards changes nothing more.
    remove("unmount");
    remove("cleared");
    b.settle();
    expect(b.rawHistory.back).toHaveBeenCalledTimes(1);
  });

  it("5. Forward into the guard entry: no question", () => {
    const b = fakeBrowser();
    installLeaveGuard(b.win, b.doc, CREATE_LEAVE_MESSAGE, b.history);
    b.move(-1); // on the page's own entry, the guard entry ahead
    const event = b.pressForward();
    expect(event.stopped).toBe(false);
    expect(b.confirm).not.toHaveBeenCalled();
    expect(b.listenerCount("popstate")).toBe(1);
  });

  it("6. work cleared by a send: the guard entry is used up once, its popstate swallowed, no question", () => {
    const b = fakeBrowser([false]);
    const remove = installLeaveGuard(b.win, b.doc, CREATE_LEAVE_MESSAGE, b.history);
    remove("cleared");
    expect(b.rawHistory.back).toHaveBeenCalledTimes(1);
    b.settle();
    expect(b.index()).toBe(1);
    expect(b.rawHistory.state).toBe(b.ROUTER_STATE);
    expect(b.confirm).not.toHaveBeenCalled();
    expect(b.routerSaw).toHaveLength(0);
    expect(b.listenerCount("popstate")).toBe(0);
    expect(b.listenerCount("beforeunload")).toBe(0);
    // The person's next Back is an ordinary one, in one press.
    b.pressBack();
    expect(b.location.href).toBe(b.PREVIOUS);
    expect(b.confirm).not.toHaveBeenCalled();
    expect(b.routerSaw).toEqual([{ __NA: true }]);
  });

  it("6b. work comes back before the used-up entry's popstate lands: no question, and the guard entry is pushed after it", () => {
    const b = fakeBrowser([false]);
    const remove = installLeaveGuard(b.win, b.doc, CREATE_LEAVE_MESSAGE, b.history);
    remove("cleared");
    installLeaveGuard(b.win, b.doc, CREATE_LEAVE_MESSAGE, b.history);
    b.settle();
    expect(b.confirm).not.toHaveBeenCalled();
    expect(b.index()).toBe(2);
    expect(b.entries).toHaveLength(3);
    b.pressBack();
    expect(b.confirm).toHaveBeenCalledTimes(1);
  });

  it("7. removed on unmount after a navigation: no back()", () => {
    const b = fakeBrowser();
    const remove = installLeaveGuard(b.win, b.doc, CREATE_LEAVE_MESSAGE, b.history);
    b.rawHistory.pushState({ __NA: true }, "", "https://vibesocials.wtf/media"); // the app navigates
    remove("unmount");
    b.settle();
    expect(b.rawHistory.back).not.toHaveBeenCalled();
    expect(b.listenerCount("popstate")).toBe(0);
  });

  it("7b. removed with no reason given: never a back()", () => {
    const b = fakeBrowser();
    const remove = installLeaveGuard(b.win, b.doc, CREATE_LEAVE_MESSAGE, b.history);
    remove();
    b.settle();
    expect(b.rawHistory.back).not.toHaveBeenCalled();
  });

  it("7c. cleared after the app moved to another page: no back()", () => {
    const b = fakeBrowser();
    const remove = installLeaveGuard(b.win, b.doc, CREATE_LEAVE_MESSAGE, b.history);
    b.rawHistory.pushState({ __NA: true }, "", "https://vibesocials.wtf/media");
    remove("cleared");
    b.settle();
    expect(b.rawHistory.back).not.toHaveBeenCalled();
  });

  it("7d. a stale guard entry reached with no guard installed is an ordinary page", () => {
    const b = fakeBrowser();
    const remove = installLeaveGuard(b.win, b.doc, CREATE_LEAVE_MESSAGE, b.history);
    remove("unmount");
    b.pressBack();
    b.pressForward();
    expect(b.confirm).not.toHaveBeenCalled();
    expect(b.routerSaw).toHaveLength(2);
  });

  it("without a history passed: no history change, as before", () => {
    const b = fakeBrowser();
    const remove = installLeaveGuard(b.win, b.doc, CREATE_LEAVE_MESSAGE);
    expect(b.rawHistory.pushState).not.toHaveBeenCalled();
    expect(b.listenerCount("popstate")).toBe(0);
    remove("cleared");
    expect(b.rawHistory.back).not.toHaveBeenCalled();
  });
});

// --- leaving by the app's own full load ------------------------------------
// 2026-12-01: the account menu switches workspace, makes a new one or signs out
// first and loads the page after, so beforeunload asked too late: Cancel kept a
// Create page whose session already belonged to another workspace. The menu
// asks first through confirmLeaveIfUnsent.

describe("confirmLeaveIfUnsent", () => {
  it("no guard installed: yes, without asking", () => {
    const b = fakeBrowser([false]);
    expect(confirmLeaveIfUnsent()).toBe(true);
    expect(b.confirm).not.toHaveBeenCalled();
  });

  it("work, Cancel: no, and the guard stays as it was", () => {
    const b = fakeBrowser([false]);
    const remove = installLeaveGuard(b.win, b.doc, BULK_LEAVE_MESSAGE, b.history);
    expect(confirmLeaveIfUnsent()).toBe(false);
    expect(b.confirm).toHaveBeenCalledWith(BULK_LEAVE_MESSAGE);
    expect(b.listenerCount("beforeunload")).toBe(1);
    expect(b.listenerCount("popstate")).toBe(1);
    expect(b.docListeners.size).toBe(1);
    expect(b.rawHistory.back).not.toHaveBeenCalled();
    remove("unmount");
  });

  it("work, OK: yes, and every part of the guard is off, so the load that follows asks nothing", () => {
    const b = fakeBrowser([true]);
    const remove = installLeaveGuard(b.win, b.doc, CREATE_LEAVE_MESSAGE, b.history);
    expect(confirmLeaveIfUnsent()).toBe(true);
    expect(b.confirm).toHaveBeenCalledTimes(1);
    expect(b.listenerCount("beforeunload")).toBe(0);
    expect(b.listenerCount("popstate")).toBe(0);
    expect(b.docListeners.size).toBe(0);
    // Nothing moves in the history: the app's own load is the way out.
    b.settle();
    expect(b.rawHistory.back).not.toHaveBeenCalled();
    // The page's own cleanup later changes nothing, and a second ask is a plain yes.
    remove("cleared");
    b.settle();
    expect(b.rawHistory.back).not.toHaveBeenCalled();
    expect(confirmLeaveIfUnsent()).toBe(true);
    expect(b.confirm).toHaveBeenCalledTimes(1);
  });

  it("a guard installed and then removed (a send): yes, without asking", () => {
    const b = fakeBrowser([false]);
    const remove = installLeaveGuard(b.win, b.doc, CREATE_LEAVE_MESSAGE, b.history);
    remove("cleared");
    b.settle();
    expect(confirmLeaveIfUnsent()).toBe(true);
    expect(b.confirm).not.toHaveBeenCalled();
  });
});

// --- fix round 1 --------------------------------------------------------------

const MEDIA = "https://vibesocials.wtf/media";
const PREVIOUS_PAGE = "https://vibesocials.wtf/dashboard";

describe("the Back button: stale guard entries and other addresses", () => {
  /** Work typed, a link followed with OK, then Back onto the stale guard entry and work typed again. */
  function onStaleGuardEntry(answers: boolean[]) {
    const b = fakeBrowser(answers);
    const first = installLeaveGuard(b.win, b.doc, CREATE_LEAVE_MESSAGE, b.history);
    b.rawHistory.pushState({ __NA: true }, "", MEDIA); // the app navigates after the link's OK
    first("unmount");
    b.pressBack(); // the app shows Create again, on the stale guard entry
    b.routerSaw.length = 0;
    b.rawHistory.pushState.mockClear();
    const remove = installLeaveGuard(b.win, b.doc, CREATE_LEAVE_MESSAGE, b.history);
    return { b, remove };
  }

  it("a stale guard entry current at install is reused: nothing pushed", () => {
    const { b } = onStaleGuardEntry([]);
    expect(b.rawHistory.pushState).not.toHaveBeenCalled();
    expect(b.listenerCount("popstate")).toBe(1);
  });

  it("Forward off it to another address, Cancel: the app never moves, and the guard entry is pushed at the page's own address and router state", () => {
    const { b } = onStaleGuardEntry([false]);
    const event = b.pressForward();
    expect(b.confirm).toHaveBeenCalledWith(CREATE_LEAVE_MESSAGE);
    expect(event.stopped).toBe(true);
    expect(b.routerSaw).toHaveLength(0);
    expect(b.rawHistory.pushState).toHaveBeenCalledTimes(1);
    expect(b.location.href).toBe(HERE);
    expect(b.rawHistory.state).toMatchObject({ ...b.ROUTER_STATE, __vsLeaveGuard: true });
    expect(b.rawHistory.back).not.toHaveBeenCalled();
    expect(b.listenerCount("beforeunload")).toBe(1);
  });

  it("Forward off it to another address, OK: the app goes there, with no back() and nothing asked again", () => {
    const { b } = onStaleGuardEntry([true]);
    const event = b.pressForward();
    expect(event.stopped).toBe(false);
    expect(b.routerSaw).toEqual([{ __NA: true }]);
    expect(b.location.href).toBe(MEDIA);
    expect(b.rawHistory.back).not.toHaveBeenCalled();
    expect(b.listenerCount("popstate")).toBe(0);
    expect(b.listenerCount("beforeunload")).toBe(0);
    expect(b.confirm).toHaveBeenCalledTimes(1);
  });

  it("Back from it onto the page's own entry still asks as before, and Cancel keeps the page", () => {
    const { b } = onStaleGuardEntry([false]);
    const event = b.pressBack();
    expect(event.stopped).toBe(true);
    expect(b.confirm).toHaveBeenCalledTimes(1);
    expect(b.location.href).toBe(HERE);
    expect(b.rawHistory.state).toMatchObject({ __vsLeaveGuard: true });
  });
});

describe("rearmLeaveGuards", () => {
  it("puts back exactly the guards confirmLeaveIfUnsent took down, asking nothing and pushing nothing", () => {
    const b = fakeBrowser([true, false]);
    const remove = installLeaveGuard(b.win, b.doc, BULK_LEAVE_MESSAGE, b.history);
    expect(confirmLeaveIfUnsent()).toBe(true);
    expect(b.listenerCount("beforeunload")).toBe(0);
    rearmLeaveGuards();
    expect(b.confirm).toHaveBeenCalledTimes(1);
    expect(b.rawHistory.pushState).toHaveBeenCalledTimes(1);
    expect(b.listenerCount("beforeunload")).toBe(1);
    expect(b.listenerCount("popstate")).toBe(1);
    expect(b.docListeners.size).toBe(1);
    // The same message, and Back is guarded again.
    b.pressBack();
    expect(b.confirm).toHaveBeenLastCalledWith(BULK_LEAVE_MESSAGE);
    expect(b.location.href).toBe(HERE);
    // The hook still owns it: its cleanup takes it all down.
    remove("unmount");
    expect(b.listenerCount("beforeunload")).toBe(0);
    expect(b.listenerCount("popstate")).toBe(0);
    expect(b.docListeners.size).toBe(0);
  });

  it("a guard its owner removed in the meantime stays down; with nothing taken down it does nothing", () => {
    const b = fakeBrowser([true]);
    const remove = installLeaveGuard(b.win, b.doc, CREATE_LEAVE_MESSAGE, b.history);
    expect(confirmLeaveIfUnsent()).toBe(true);
    remove("unmount");
    rearmLeaveGuards();
    expect(b.listenerCount("beforeunload")).toBe(0);
    rearmLeaveGuards();
    expect(b.listenerCount("beforeunload")).toBe(0);
  });

  it("after a re-arm, a second confirmLeaveIfUnsent asks again", () => {
    const b = fakeBrowser([true, false]);
    installLeaveGuard(b.win, b.doc, CREATE_LEAVE_MESSAGE, b.history);
    confirmLeaveIfUnsent();
    rearmLeaveGuards();
    expect(confirmLeaveIfUnsent()).toBe(false);
    expect(b.confirm).toHaveBeenCalledTimes(2);
  });
});

describe("the Back button: no page to go back to", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("the tab's first entry (new tab, installed app, share target): no guard entry, no popstate listener; close and links still ask", () => {
    const b = fakeBrowser([], { firstEntry: true });
    installLeaveGuard(b.win, b.doc, CREATE_LEAVE_MESSAGE, b.history);
    expect(b.rawHistory.pushState).not.toHaveBeenCalled();
    expect(b.listenerCount("popstate")).toBe(0);
    expect(b.listenerCount("beforeunload")).toBe(1);
    expect(b.docListeners.size).toBe(1);
  });

  it("OK, but the back() goes nowhere: after a short wait the guard is up again with its guard entry", () => {
    vi.useFakeTimers();
    const b = fakeBrowser([true]);
    installLeaveGuard(b.win, b.doc, CREATE_LEAVE_MESSAGE, b.history);
    b.rawHistory.back.mockImplementation(() => {}); // no popstate ever comes
    b.pressBack();
    expect(b.listenerCount("beforeunload")).toBe(0);
    vi.advanceTimersByTime(399);
    expect(b.listenerCount("beforeunload")).toBe(0);
    vi.advanceTimersByTime(1);
    expect(b.listenerCount("beforeunload")).toBe(1);
    expect(b.listenerCount("popstate")).toBe(1);
    expect(b.docListeners.size).toBe(1);
    expect(b.rawHistory.pushState).toHaveBeenCalledTimes(2);
    expect(b.rawHistory.state).toMatchObject({ ...b.ROUTER_STATE, __vsLeaveGuard: true });
  });

  it("OK, and the back() lands: nothing is put back after the wait", () => {
    vi.useFakeTimers();
    const b = fakeBrowser([true]);
    installLeaveGuard(b.win, b.doc, CREATE_LEAVE_MESSAGE, b.history);
    b.pressBack();
    b.settle();
    expect(b.location.href).toBe(b.PREVIOUS);
    vi.advanceTimersByTime(1000);
    expect(b.listenerCount("beforeunload")).toBe(0);
    expect(b.listenerCount("popstate")).toBe(0);
    expect(b.rawHistory.pushState).toHaveBeenCalledTimes(1);
  });
});

// The live form tests' window has a history with no pushState (as an old or
// embedded browser might): the Back part is skipped, the rest still guards.
describe("a history that can't push", () => {
  it.each([
    ["no pushState", { state: null, length: 3, back: vi.fn() }],
    ["no back", { state: null, length: 3, pushState: vi.fn() }],
    ["nothing at all", {}],
  ])("%s: installs without throwing, nothing pushed, links still ask", (_name, partial) => {
    const t = fakeTargets(false);
    const history = partial as unknown as NonNullable<Parameters<typeof installLeaveGuard>[3]>;
    let remove: ReturnType<typeof installLeaveGuard> = () => {};
    expect(() => {
      remove = installLeaveGuard(t.win, t.doc, CREATE_LEAVE_MESSAGE, history);
    }).not.toThrow();
    expect(t.winListeners.has("popstate")).toBe(false);
    expect(t.winListeners.has("beforeunload")).toBe(true);
    const event = click(el("A", { href: "/queue" }));
    t.docListeners.get("click")!.fn(event);
    expect(t.confirm).toHaveBeenCalledWith(CREATE_LEAVE_MESSAGE);
    expect(event.preventDefault).toHaveBeenCalled();
    // The app's own leave still asks and puts back without touching the history.
    t.confirm.mockReturnValue(true);
    expect(() => confirmLeaveIfUnsent()).not.toThrow();
    expect(() => rearmLeaveGuards()).not.toThrow();
    expect(() => remove("cleared")).not.toThrow();
    expect(t.winListeners.size).toBe(0);
  });
});

// --- fix round 2 --------------------------------------------------------------

describe("a #fragment link is not a leave", () => {
  it("Skip to content with work: nothing asked, every guard still up", () => {
    const b = fakeBrowser([true]);
    installLeaveGuard(b.win, b.doc, CREATE_LEAVE_MESSAGE, b.history);
    const event = b.followFragment("#main-content");
    expect(b.confirm).not.toHaveBeenCalled();
    expect(event.stopped).toBe(false);
    expect(b.rawHistory.pushState).toHaveBeenCalledTimes(1);
    expect(b.listenerCount("beforeunload")).toBe(1);
    expect(b.listenerCount("popstate")).toBe(1);
    expect(b.docListeners.size).toBe(1);
  });

  it("then Back from #main-content onto the guard entry: nothing asked; Back again off the guard: asks as before", () => {
    const b = fakeBrowser([false]);
    installLeaveGuard(b.win, b.doc, CREATE_LEAVE_MESSAGE, b.history);
    b.followFragment("#main-content");
    b.pressBack();
    expect(b.confirm).not.toHaveBeenCalled();
    expect(b.location.href).toBe(HERE);
    const event = b.pressBack();
    expect(b.confirm).toHaveBeenCalledTimes(1);
    expect(event.stopped).toBe(true);
    expect(b.location.href).toBe(HERE);
    expect(b.rawHistory.state).toMatchObject({ __vsLeaveGuard: true });
  });
});

describe("OK's back() that lands on this same page", () => {
  it("lands on another entry of this page: the guards are back, and the next Back asks", () => {
    const b = fakeBrowser([true, false]);
    // An older visit of this same page sits behind it: dashboard, Create (older), Create.
    b.entries[0] = { state: { __NA: true }, url: HERE };
    b.entries.unshift({ state: { __NA: true }, url: PREVIOUS_PAGE });
    b.move(1); // the index still pointed at the older Create; on to the current one
    installLeaveGuard(b.win, b.doc, CREATE_LEAVE_MESSAGE, b.history);
    b.pressBack(); // off the guard entry: OK
    b.settle(); // its back() lands on the older entry of this page
    expect(b.location.href).toBe(HERE);
    expect(b.listenerCount("beforeunload")).toBe(1);
    expect(b.docListeners.size).toBe(1);
    expect(b.rawHistory.state).toMatchObject({ __vsLeaveGuard: true });
    b.pressBack();
    expect(b.confirm).toHaveBeenCalledTimes(2);
  });

  it("lands on the previous page: nothing is put back, as before", () => {
    const b = fakeBrowser([true]);
    installLeaveGuard(b.win, b.doc, CREATE_LEAVE_MESSAGE, b.history);
    b.pressBack();
    b.settle();
    expect(b.location.href).toBe(b.PREVIOUS);
    expect(b.listenerCount("beforeunload")).toBe(0);
    expect(b.listenerCount("popstate")).toBe(0);
    expect(b.docListeners.size).toBe(0);
  });
});

describe("re-arm after the guard flag was replaced away", () => {
  it("the current entry lost the flag: one push; a second re-arm pushes nothing", () => {
    const b = fakeBrowser([true, true]);
    installLeaveGuard(b.win, b.doc, CREATE_LEAVE_MESSAGE, b.history);
    b.replaceCurrentState({ ...b.ROUTER_STATE });
    b.rawHistory.pushState.mockClear();
    confirmLeaveIfUnsent();
    rearmLeaveGuards();
    expect(b.rawHistory.pushState).toHaveBeenCalledTimes(1);
    expect(b.rawHistory.state).toMatchObject({ __vsLeaveGuard: true });
    confirmLeaveIfUnsent();
    rearmLeaveGuards();
    expect(b.rawHistory.pushState).toHaveBeenCalledTimes(1);
  });
});
