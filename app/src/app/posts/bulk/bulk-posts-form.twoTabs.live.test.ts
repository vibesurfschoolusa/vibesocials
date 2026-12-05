import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * R105-A fix round 2: two Add many tabs of one workspace on one browser. Each
 * tab has its own session storage (its tab id) and both share local storage.
 * A row sent from one tab is never sent again from the other; only the tab
 * that wrote the kept batch (or restored it) writes or clears it.
 */

vi.mock("next/link", async () => {
  const { createElement: h } = await import("react");
  return { default: ({ href, children, ...rest }: { href: string; children: unknown }) => h("a", { href, ...rest }, children as never) };
});
vi.mock("next/navigation", () => ({ useSearchParams: () => new URLSearchParams(), useRouter: () => ({ push() {}, refresh() {} }) }));
vi.mock("@/hooks/useConnections", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/hooks/useConnections")>()),
  useConnections: () => ({ connections: [{ platform: "x", connected: true }], loading: false, error: null, reload: () => {} }),
}));
vi.mock("@/lib/prepareUploadFile", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/prepareUploadFile")>()),
  prepareUploadFile: (file: File) => Promise.resolve(file),
}));
vi.mock("@vercel/blob/client", () => ({
  upload: (key: string) => Promise.resolve({ url: `https://blob.example/${key}` }),
}));

import { makeDocument, type FakeNode } from "@/components/shell/fakeDom.testkit";
import { ToastProvider } from "@/components/ui/toast";
import { BULK_OTHER_TAB_TEXT, BULK_WRITE_AGAIN_LOST_TEXT, bulkAlreadySentText, bulkDraftKey } from "@/lib/bulkDraft";
import { BulkPostsForm } from "./bulk-posts-form";

const MAX_AGE = 6 * 24 * 60 * 60 * 1000;
const KEY = bulkDraftKey("ws-1", "user-1");

type Tab = { root: Root; node: FakeNode; session: Map<string, string> };
let doc: ReturnType<typeof makeDocument>["doc"];
let store: Map<string, string>;
let storageFull: boolean;
let session: Map<string, string>;
let posts: number;
let attempts: number;
let refuseFrom: number;
let tabs: Tab[];

const fetchMock = vi.fn(async (input: unknown, init?: { method?: string }) => {
  const url = String(input);
  if (url.startsWith("/api/posts/scheduled-times")) return Response.json({ times: [], slots: [] });
  if (url === "/api/posts" && init?.method === "POST") {
    attempts += 1;
    if (attempts >= refuseFrom) {
      return Response.json({ error: "This post was refused." }, { status: 400 });
    }
    posts += 1;
    return Response.json({ postJob: { id: `post-${posts}` } });
  }
  return Response.json({});
});

function findAll(node: FakeNode, test: (n: FakeNode) => boolean, hits: FakeNode[] = []): FakeNode[] {
  if (test(node)) hits.push(node);
  for (const child of node.childNodes) findAll(child, test, hits);
  return hits;
}
function props(node: FakeNode): Record<string, (arg?: unknown) => unknown> {
  const key = Object.keys(node).find((k) => k.startsWith("__reactProps$"));
  return node[key as string] as Record<string, (arg?: unknown) => unknown>;
}
function byId(tab: Tab, id: string): FakeNode {
  const hit = findAll(tab.node, (n) => n.attributes?.id === id)[0];
  if (!hit) throw new Error(`no #${id}`);
  return hit;
}
function buttons(tab: Tab, label: string): FakeNode[] {
  return findAll(tab.node, (n) => n.nodeName === "BUTTON" && (n.textContent as string).trim() === label);
}
function button(tab: Tab, label: string): FakeNode {
  const hit = buttons(tab, label)[0];
  if (!hit) throw new Error(`no ${label} button`);
  return hit;
}
const text = (tab: Tab) => tab.node.textContent as string;
const boxes = (tab: Tab) => findAll(tab.node, (n) => n.nodeName === "TEXTAREA");
const captions = (tab: Tab) => boxes(tab).map((n) => props(n).value as unknown as string);
const kept = () => {
  const raw = store.get(KEY);
  return raw ? (JSON.parse(raw) as { tabId: string; rows: { caption: string }[] }) : null;
};
const tabIdOf = (tab: Tab) => [...tab.session.values()][0];

async function settle() {
  for (let i = 0; i < 8; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}
async function run(step: () => unknown) {
  await act(async () => {
    void step();
  });
  await settle();
}

/** A tab opened on Add many, with its own session storage (or the one given: the same tab reloaded). */
async function open(sessionOf: Map<string, string> = new Map()): Promise<Tab> {
  const node = (doc.createElement as (tag: string) => unknown)("div") as FakeNode;
  const tab: Tab = { root: createRoot(node as unknown as HTMLElement), node, session: sessionOf };
  tabs.push(tab);
  session = sessionOf;
  await act(async () => {
    tab.root.render(
      createElement(
        ToastProvider,
        null,
        createElement(BulkPostsForm, { workspaceId: "ws-1", draftUserId: "user-1", keptUploadMaxAgeMs: MAX_AGE }),
      ),
    );
  });
  await settle();
  await run(() => props(byId(tab, "bulk-ai-captions")).onChange({ target: { checked: false } }));
  return tab;
}
async function close(tab: Tab) {
  await act(async () => tab.root.unmount());
  tabs = tabs.filter((one) => one !== tab);
}
async function addPhotos(tab: Tab, names: string[]) {
  const files = names.map((name) => new File([name], `${name}.jpg`, { type: "image/jpeg" }));
  const before = boxes(tab).length;
  await run(() => props(byId(tab, "bulk-files")).onChange({ target: { files } }));
  for (const [index, box] of boxes(tab).slice(before).entries()) {
    await run(() => props(box).onChange({ target: { value: `${names[index]} caption` } }));
  }
}
const saveAll = (tab: Tab) => run(() => props(button(tab, "Save all as drafts")).onClick({ currentTarget: null }));

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const made = makeDocument();
  doc = made.doc;
  store = new Map();
  storageFull = false;
  session = new Map();
  tabs = [];
  vi.stubGlobal("window", made.doc.defaultView);
  vi.stubGlobal("document", made.doc);
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("requestAnimationFrame", (step: () => void) => setTimeout(step, 0));
  vi.stubGlobal("cancelAnimationFrame", (id: number) => clearTimeout(id));
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  const local = {
    getItem: (key: string) => (key.startsWith("vs:bulk-") ? (store.get(key) ?? null) : null),
    setItem: (key: string, value: string) => {
      if (storageFull) throw new Error("QuotaExceededError");
      store.set(key, value);
    },
    removeItem: (key: string) => void store.delete(key),
    get length() {
      return store.size;
    },
    key: (index: number) => [...store.keys()][index] ?? null,
  };
  const sessionStorage = {
    getItem: (key: string) => session.get(key) ?? null,
    setItem: (key: string, value: string) => void session.set(key, value),
    removeItem: (key: string) => void session.delete(key),
  };
  Object.assign(made.doc.defaultView as object, {
    localStorage: local,
    sessionStorage,
    matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }),
    location: { href: "http://localhost/posts/bulk" },
    confirm: () => false,
    addEventListener() {},
    removeEventListener() {},
  });
  Object.assign(made.doc, { addEventListener() {}, removeEventListener() {} });
  posts = 0;
  attempts = 0;
  refuseFrom = Number.POSITIVE_INFINITY;
});

afterEach(async () => {
  for (const tab of [...tabs]) await close(tab);
  vi.unstubAllGlobals();
});

describe("Add many in two tabs", () => {
  it("B restores A's rows, A sends them all: B's send posts nothing and says they were sent from another tab", async () => {
    const a = await open();
    await addPhotos(a, ["a", "b"]);
    const b = await open();
    await run(() => props(button(b, "Restore")).onClick());
    expect(captions(b)).toEqual(["a caption", "b caption"]);
    await saveAll(a);
    expect(posts).toBe(2);
    await saveAll(b);
    expect(posts).toBe(2);
    expect(captions(b)).toEqual([]);
    expect(text(b)).toContain(bulkAlreadySentText(2));
  }, 30_000);

  it("A sends 2 of 5, B restores: B gets and can send only the other 3", async () => {
    refuseFrom = 3;
    const a = await open();
    await addPhotos(a, ["a", "b", "c", "d", "e"]);
    await saveAll(a);
    expect(posts).toBe(2);
    await close(a);
    refuseFrom = Number.POSITIVE_INFINITY;
    const b = await open();
    await run(() => props(button(b, "Restore")).onClick());
    expect(captions(b)).toEqual(["c caption", "d caption", "e caption"]);
    await saveAll(b);
    expect(posts).toBe(5);
    expect(text(b)).not.toContain("already sent from another tab");
  }, 40_000);

  it("B adding its own rows never overwrites A's batch, and B says once that its posts aren't kept", async () => {
    const a = await open();
    await addPhotos(a, ["a"]);
    const b = await open();
    await addPhotos(b, ["mine", "also"]);
    expect(kept()).toMatchObject({ tabId: tabIdOf(a), rows: [{ caption: "a caption" }] });
    expect(text(b).split(BULK_OTHER_TAB_TEXT)).toHaveLength(2);
    expect(text(a)).not.toContain(BULK_OTHER_TAB_TEXT);
  }, 30_000);

  it("Restore makes the batch this tab's; A's send then never clears it", async () => {
    const a = await open();
    await addPhotos(a, ["a", "b"]);
    const b = await open();
    await run(() => props(button(b, "Restore")).onClick());
    expect(kept()?.tabId).toBe(tabIdOf(b));
    await run(() => props(boxes(b)[0]).onChange({ target: { value: "edited in B" } }));
    await saveAll(a);
    expect(posts).toBe(2);
    expect(kept()).toMatchObject({ tabId: tabIdOf(b), rows: [{ caption: "edited in B" }, { caption: "b caption" }] });
    expect(text(a)).toContain(BULK_OTHER_TAB_TEXT);
  }, 30_000);

  it("the same tab after an iOS reload keeps writing its batch", async () => {
    const a = await open();
    await addPhotos(a, ["a"]);
    const sessionA = a.session;
    await close(a);
    const again = await open(sessionA);
    await run(() => props(button(again, "Restore")).onClick());
    await run(() => props(boxes(again)[0]).onChange({ target: { value: "after the reload" } }));
    expect(kept()).toMatchObject({ tabId: tabIdOf(again), rows: [{ caption: "after the reload" }] });
    await addPhotos(again, ["more"]);
    expect(kept()?.rows).toHaveLength(2);
    expect(text(again)).not.toContain(BULK_OTHER_TAB_TEXT);
  }, 30_000);

  it("storage full after a save: the key is removed and nothing stale is offered", async () => {
    const a = await open();
    await addPhotos(a, ["a"]);
    expect(kept()).not.toBeNull();
    storageFull = true;
    await run(() => props(boxes(a)[0]).onChange({ target: { value: "not kept" } }));
    expect(store.has(KEY)).toBe(false);
    const sessionA = a.session;
    await close(a);
    storageFull = false;
    const again = await open(sessionA);
    expect(buttons(again, "Restore")).toHaveLength(0);
  }, 30_000);

  it("a Write again running when the tab went: the earlier caption comes back with a note", async () => {
    const a = await open();
    await addPhotos(a, ["a"]);
    const raw = JSON.parse(store.get(KEY)!) as { rows: Record<string, unknown>[] };
    raw.rows[0] = { ...raw.rows[0], writeAgainLost: true };
    store.set(KEY, JSON.stringify(raw));
    const sessionA = a.session;
    await close(a);
    const again = await open(sessionA);
    await run(() => props(button(again, "Restore")).onClick());
    expect(captions(again)).toEqual(["a caption"]);
    expect(text(again)).toContain(BULK_WRITE_AGAIN_LOST_TEXT);
  }, 30_000);
});
