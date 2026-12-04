import { describe, expect, it, vi } from "vitest";

import { loadLazyImages } from "./print-button";

type Listener = () => void;

function fakeImage(complete: boolean) {
  const listeners: Record<string, Listener[]> = {};
  return {
    loading: "lazy",
    complete,
    addEventListener: (type: string, fn: Listener) => {
      (listeners[type] ??= []).push(fn);
    },
    fire: (type: string) => listeners[type]?.forEach((fn) => fn()),
  };
}

function root(images: ReturnType<typeof fakeImage>[]) {
  const query = vi.fn(() => images);
  return { root: { querySelectorAll: query } as unknown as ParentNode, query };
}

// R82-T item 4: a lazy image that never scrolled into view prints blank in
// some browsers, so the Print button loads every one before printing.
describe("loadLazyImages", () => {
  it("turns every lazy image eager and waits until each has loaded or failed", async () => {
    const a = fakeImage(false);
    const b = fakeImage(false);
    const done = fakeImage(true);
    const { root: r, query } = root([a, b, done]);
    let settled = false;
    const waiting = loadLazyImages(r, 10_000).then(() => {
      settled = true;
    });
    expect(query).toHaveBeenCalledWith('img[loading="lazy"]');
    expect([a.loading, b.loading, done.loading]).toEqual(["eager", "eager", "eager"]);
    a.fire("load");
    await Promise.resolve();
    expect(settled).toBe(false);
    b.fire("error");
    await waiting;
    expect(settled).toBe(true);
  });

  it("prints anyway after the time limit when an image never answers", async () => {
    vi.useFakeTimers();
    try {
      const stuck = fakeImage(false);
      const waiting = loadLazyImages(root([stuck]).root, 5_000);
      await vi.advanceTimersByTimeAsync(5_000);
      await expect(waiting).resolves.toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  }, 5_000);

  it("returns at once when nothing is waiting", async () => {
    await expect(loadLazyImages(root([fakeImage(true)]).root)).resolves.toBeUndefined();
  });
});
