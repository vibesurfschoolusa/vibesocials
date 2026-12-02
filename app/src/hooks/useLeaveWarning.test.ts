import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { makeDocument, type FakeNode } from "@/components/shell/fakeDom.testkit";
import { useLeaveWarning } from "./useLeaveWarning";

/**
 * 2026-11-30: the leave guard is on only while there is unsent work, and goes
 * with the work or the page.
 */

let root: Root;
let winListeners: Map<string, unknown>;
let docListeners: Map<string, unknown>;
const confirm = vi.fn(() => false);
let historyState: Record<string, unknown> | null;
// A fresh one per test: a cleared guard's back() is never answered with a
// popstate here, and the guard rightly waits for it on that history.
function makeHistory() {
  return {
    get state() {
      return historyState;
    },
    pushState: vi.fn((state: Record<string, unknown> | null) => {
      historyState = state;
    }),
    back: vi.fn(),
  };
}
let history: ReturnType<typeof makeHistory>;

function Probe({ active }: { active: boolean }) {
  useLeaveWarning(active, "Leave?");
  return null;
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const made = makeDocument();
  winListeners = new Map();
  historyState = { __NA: true };
  history = makeHistory();
  docListeners = new Map();
  const win = made.doc.defaultView as Record<string, unknown>;
  Object.assign(win, {
    location: { href: "http://localhost/posts/new" },
    history,
    confirm,
    addEventListener: (type: string, fn: unknown) => winListeners.set(type, fn),
    removeEventListener: (type: string, fn: unknown) => {
      if (winListeners.get(type) === fn) winListeners.delete(type);
    },
  });
  // React's own root listeners go on the container, not on document.
  Object.assign(made.doc, {
    addEventListener: (type: string, fn: unknown) => docListeners.set(type, fn),
    removeEventListener: (type: string, fn: unknown) => {
      if (docListeners.get(type) === fn) docListeners.delete(type);
    },
  });
  vi.stubGlobal("window", win);
  vi.stubGlobal("document", made.doc);
  root = createRoot(made.container as unknown as HTMLElement);
});

afterEach(() => {
  vi.unstubAllGlobals();
  confirm.mockClear();
});

const render = (active: boolean) => act(async () => root.render(createElement(Probe, { active })));

describe("useLeaveWarning", () => {
  it("no work: nothing listens, so a link click never asks", async () => {
    await render(false);
    expect(winListeners.has("beforeunload")).toBe(false);
    expect(docListeners.has("click")).toBe(false);
    await act(async () => root.unmount());
  });

  it("set while there is work, removed when the work is gone (a send)", async () => {
    await render(true);
    expect(winListeners.has("beforeunload")).toBe(true);
    expect(docListeners.has("click")).toBe(true);
    await render(false);
    expect(winListeners.has("beforeunload")).toBe(false);
    expect(docListeners.has("click")).toBe(false);
    await act(async () => root.unmount());
  });

  it("removed on unmount", async () => {
    await render(true);
    await act(async () => root.unmount());
    expect(winListeners.has("beforeunload")).toBe(false);
    expect(docListeners.has("click")).toBe(false);
  });

  it("a link clicked with work asks the question", async () => {
    await render(true);
    const link = { nodeName: "A", parentNode: null, getAttribute: (n: string) => (n === "href" ? "/queue" : null) };
    const event = { target: link as unknown as FakeNode, button: 0, preventDefault: vi.fn(), stopPropagation: vi.fn() };
    (docListeners.get("click") as (e: unknown) => void)(event);
    expect(confirm).toHaveBeenCalledWith("Leave?");
    expect(event.preventDefault).toHaveBeenCalled();
    await act(async () => root.unmount());
  });

  // 2026-12-01: the Back button.
  it("no work: the history is never touched", async () => {
    await render(false);
    expect(history.pushState).not.toHaveBeenCalled();
    expect(winListeners.has("popstate")).toBe(false);
    await act(async () => root.unmount());
    expect(history.back).not.toHaveBeenCalled();
  });

  it("work: a guard entry; a re-render pushes no second one", async () => {
    await render(true);
    await render(true);
    expect(history.pushState).toHaveBeenCalledTimes(1);
    expect(winListeners.has("popstate")).toBe(true);
    await act(async () => root.unmount());
  });

  it("work cleared while the page stays (a send): the guard entry is used up with one back()", async () => {
    await render(true);
    await render(false);
    expect(history.back).toHaveBeenCalledTimes(1);
    await act(async () => root.unmount());
    expect(history.back).toHaveBeenCalledTimes(1);
  });

  it("unmount with work (the app went elsewhere): no back()", async () => {
    await render(true);
    await act(async () => root.unmount());
    expect(history.back).not.toHaveBeenCalled();
  });
});
