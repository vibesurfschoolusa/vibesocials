import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * R72 RC2: when the first read of the saved watch list failed, its line said
 * to press Fetch locations from Google, and Fetch only listed the locations.
 * The ticks never appeared. Fetch now reads the saved list again when it isn't loaded.
 */

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("@/components/ui/toast", () => ({ useToast: () => ({ success: vi.fn(), error: vi.fn() }) }));

import { makeDocument, type FakeNode } from "@/components/shell/fakeDom.testkit";

import { GoogleBusinessLocationForm } from "./google-business-location-form";

let root: Root;
let container: FakeNode;
const fetchMock = vi.fn();

function find(node: FakeNode, test: (n: FakeNode) => boolean): FakeNode | null {
  if (test(node)) return node;
  for (const child of node.childNodes) {
    const hit = find(child, test);
    if (hit) return hit;
  }
  return null;
}
function count(node: FakeNode, test: (n: FakeNode) => boolean): number {
  return (test(node) ? 1 : 0) + node.childNodes.reduce((sum, child) => sum + count(child, test), 0);
}
function props(node: FakeNode): Record<string, (arg?: unknown) => unknown> {
  const key = Object.keys(node).find((k) => k.startsWith("__reactProps$"));
  return node[key as string] as Record<string, (arg?: unknown) => unknown>;
}
async function settle() {
  for (let i = 0; i < 5; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}
const isBox = (n: FakeNode) => n.nodeName === "INPUT" && (n.attributes?.type === "checkbox" || n.type === "checkbox");

const LISTING = {
  locations: [
    { resourceName: "accounts/1/locations/2", title: "Main", storeCode: null, address: null, accountName: null },
    { resourceName: "accounts/1/locations/3", title: "Pier", storeCode: null, address: null, accountName: null },
  ],
};

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const made = makeDocument();
  container = made.container;
  // The fake page has no <select> options; React reads them when a select mounts.
  const fakeDoc = made.doc as unknown as { createElement: (tag: string) => FakeNode };
  const create = fakeDoc.createElement.bind(fakeDoc);
  fakeDoc.createElement = (tag: string) => {
    const node = create(tag);
    if (tag.toLowerCase() === "select") (node as unknown as { options: unknown[] }).options = [];
    return node;
  };
  vi.stubGlobal("window", made.doc.defaultView);
  vi.stubGlobal("document", made.doc);
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  root = createRoot(container as unknown as HTMLElement);
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

async function pressFetch() {
  const button = find(container, (n) => n.nodeName === "BUTTON" && (n.textContent as string).includes("Fetch locations from Google"))!;
  await act(async () => {
    void props(button).onClick();
  });
  await settle();
}

describe("Watch reviews at: a failed first read", () => {
  it("is read again by Fetch, and the ticks appear", async () => {
    const watchedReads: string[] = [];
    let watchedCalls = 0;
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes("/watched-locations")) {
        watchedReads.push(url);
        watchedCalls += 1;
        return watchedCalls === 1
          ? Response.json({ error: "Internal" }, { status: 500 })
          : Response.json({ watchedLocations: ["accounts/1/locations/3"] });
      }
      return Response.json(LISTING);
    });
    await act(async () => {
      root.render(createElement(GoogleBusinessLocationForm, { workspaceId: "ws-1" }));
    });
    await settle();
    expect(count(container, isBox)).toBe(0);

    await pressFetch();

    expect(watchedReads).toHaveLength(2);
    expect(count(container, isBox)).toBe(2);
  }, 5_000);

  // R78-E: the line and the "saved" text tell the owner to press Fetch to see the
  // current choice, so Fetch reads it again every time, and shows it.
  it("Fetch reads the saved choice again every time, and its ticks show it", async () => {
    let watchedCalls = 0;
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes("/watched-locations")) {
        watchedCalls += 1;
        return Response.json({ watchedLocations: watchedCalls === 1 ? null : ["accounts/1/locations/3"] });
      }
      return Response.json(LISTING);
    });
    await act(async () => {
      root.render(createElement(GoogleBusinessLocationForm, { workspaceId: "ws-1" }));
    });
    await settle();
    await pressFetch();

    expect(watchedCalls).toBe(2);
    const checked = (name: string) =>
      Boolean(props(find(container, (n) => isBox(n) && (n.parentNode?.textContent as string).includes(name))!).checked);
    expect([checked("Main"), checked("Pier")]).toEqual([false, true]);
  }, 5_000);

  it("the save carries the choice the form last read", async () => {
    let watchedCalls = 0;
    const posted: unknown[] = [];
    fetchMock.mockImplementation(async (url: string, init?: { method?: string; body?: string }) => {
      if (url.includes("/watched-locations")) {
        if (init?.method === "POST") {
          posted.push(JSON.parse(init.body ?? "{}"));
          return Response.json({ ok: true, watchedLocations: null });
        }
        watchedCalls += 1;
        return Response.json({ watchedLocations: watchedCalls === 1 ? null : ["accounts/1/locations/3"] });
      }
      return Response.json(LISTING);
    });
    await act(async () => {
      root.render(createElement(GoogleBusinessLocationForm, { workspaceId: "ws-1" }));
    });
    await settle();
    await pressFetch();
    const main = find(container, (n) => isBox(n) && (n.parentNode?.textContent as string).includes("Main"))!;
    await act(async () => {
      void props(main).onChange();
    });
    const save = find(container, (n) => n.nodeName === "BUTTON" && (n.textContent as string).includes("Save locations to watch"))!;
    await act(async () => {
      void props(save).onClick();
    });
    await settle();

    expect(posted).toEqual([
      {
        watchedLocations: ["accounts/1/locations/2", "accounts/1/locations/3"],
        baseWatchedLocations: ["accounts/1/locations/3"],
        workspaceId: "ws-1",
      },
    ]);
  }, 5_000);
});
