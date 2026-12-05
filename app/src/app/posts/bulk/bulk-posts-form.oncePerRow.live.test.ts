import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * R105-A fix round 3: never posting twice is the server's rule. Each row's
 * request carries the row's id as the post's key; the fake server below keeps
 * the rule (a key it has seen answers "already created"). Two tabs, a
 * duplicated tab, or a Send again after a lost answer post each row once.
 * The kept batch works as Create's draft: the last tab to change it keeps it,
 * and a sent row leaves it whichever tab wrote it.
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
import { BULK_ALREADY_CREATED_NOTE, BULK_WRITE_AGAIN_LOST_TEXT, bulkDraftKey } from "@/lib/bulkDraft";
import { toDateTimeLocalValue } from "@/lib/scheduling";
import { BulkPostsForm } from "./bulk-posts-form";

const MAX_AGE = 6 * 24 * 60 * 60 * 1000;
const KEY = bulkDraftKey("ws-1", "user-1");

type Tab = { root: Root; node: FakeNode };
let doc: ReturnType<typeof makeDocument>["doc"];
let store: Map<string, string>;
let storageFull: boolean;
let tabs: Tab[];
/** The fake server: each key it created a post for, and the keys every request carried. */
let created: Map<string, { id: string; status: string; scheduledFor: string | null }>;
let keysSent: (string | undefined)[];
/** The next request's answer is lost: "after" the post was made, or "before" it was. */
let loseNext: "after" | "before" | null;

const fetchMock = vi.fn(async (input: unknown, init?: { method?: string; body?: unknown }) => {
  const url = String(input);
  if (url.startsWith("/api/posts/scheduled-times")) return Response.json({ times: [], slots: [] });
  if (url === "/api/posts" && init?.method === "POST") {
    const sent = JSON.parse(String(init.body)) as { clientKey?: string; scheduledFor?: string };
    const key = sent.clientKey;
    keysSent.push(key);
    const lose = loseNext;
    loseNext = null;
    if (lose === "before") throw new TypeError("Failed to fetch");
    const existing = key ? created.get(key) : undefined;
    if (existing) {
      return Response.json({
        alreadyCreated: true,
        existing: { status: existing.status, scheduledFor: existing.scheduledFor, awaitingApproval: false },
        postJob: { id: existing.id },
        postJobId: existing.id,
        results: [],
      });
    }
    const id = `post-${created.size + 1}`;
    created.set(key ?? id, {
      id,
      status: sent.scheduledFor ? "scheduled" : "draft",
      scheduledFor: sent.scheduledFor ?? null,
    });
    if (lose === "after") throw new TypeError("Failed to fetch");
    return Response.json({ postJob: { id } });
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
const keptRows = () => {
  const raw = store.get(KEY);
  return raw ? (JSON.parse(raw) as { rows: { id: string; caption: string }[] }).rows : null;
};
const count = (haystack: string, needle: string) => haystack.split(needle).length - 1;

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

/** A tab opened on Add many; every tab shares this browser's local storage. */
async function open(): Promise<Tab> {
  const node = (doc.createElement as (tag: string) => unknown)("div") as FakeNode;
  const tab: Tab = { root: createRoot(node as unknown as HTMLElement), node };
  tabs.push(tab);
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
const restore = (tab: Tab) => run(() => props(button(tab, "Restore")).onClick());

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const made = makeDocument();
  doc = made.doc;
  store = new Map();
  storageFull = false;
  tabs = [];
  created = new Map();
  keysSent = [];
  loseNext = null;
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
  Object.assign(made.doc.defaultView as object, {
    localStorage: {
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
    },
    matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }),
    location: { href: "http://localhost/posts/bulk" },
    confirm: () => false,
    addEventListener() {},
    removeEventListener() {},
  });
  Object.assign(made.doc, { addEventListener() {}, removeEventListener() {} });
});

afterEach(async () => {
  for (const tab of [...tabs]) await close(tab);
  vi.unstubAllGlobals();
});

describe("Add many posts each row once, whatever the tabs do", () => {
  it("every request carries its row's id as the post's key", async () => {
    const a = await open();
    await addPhotos(a, ["a", "b"]);
    await saveAll(a);
    expect(keysSent).toHaveLength(2);
    expect(new Set(keysSent).size).toBe(2);
    for (const key of keysSent) expect(key).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
  }, 30_000);

  it("two tabs restore the same rows and both send: each row is posted once, the second tab's rows say already sent", async () => {
    const a = await open();
    await addPhotos(a, ["a", "b"]);
    const b = await open();
    await restore(b);
    expect(captions(b)).toEqual(["a caption", "b caption"]);
    await saveAll(a);
    await saveAll(b);
    expect(created.size).toBe(2);
    expect(count(text(b), BULK_ALREADY_CREATED_NOTE)).toBe(2);
    expect(count(text(a), BULK_ALREADY_CREATED_NOTE)).toBe(0);
    expect(text(b)).toContain("Every post is created.");
  }, 30_000);

  it("a duplicated tab (the same kept rows) sending first: the first tab's rows say already sent", async () => {
    const a = await open();
    await addPhotos(a, ["a", "b"]);
    const copy = await open();
    await restore(copy);
    await saveAll(copy);
    await saveAll(a);
    expect(created.size).toBe(2);
    expect(count(text(a), BULK_ALREADY_CREATED_NOTE)).toBe(2);
  }, 30_000);

  it("a lost answer, then Send again from a new tab: already created when it had landed", async () => {
    const a = await open();
    await addPhotos(a, ["a"]);
    loseNext = "after";
    await saveAll(a);
    expect(created.size).toBe(1);
    await close(a);
    const b = await open();
    await restore(b);
    await run(() => props(button(b, "Send again")).onClick());
    await saveAll(b);
    expect(created.size).toBe(1);
    expect(text(b)).toContain(BULK_ALREADY_CREATED_NOTE);
  }, 30_000);

  it("a lost answer, then Send again from a new tab: created when it had not landed", async () => {
    const a = await open();
    await addPhotos(a, ["a"]);
    loseNext = "before";
    await saveAll(a);
    expect(created.size).toBe(0);
    await close(a);
    const b = await open();
    await restore(b);
    await run(() => props(button(b, "Send again")).onClick());
    await saveAll(b);
    expect(created.size).toBe(1);
    expect(text(b)).not.toContain(BULK_ALREADY_CREATED_NOTE);
  }, 30_000);

  it("a sent row leaves the kept batch even when another tab wrote it last", async () => {
    const a = await open();
    await addPhotos(a, ["a", "b"]);
    const b = await open();
    await restore(b);
    await run(() => props(boxes(b)[0]).onChange({ target: { value: "edited in B" } }));
    expect(keptRows()?.map((row) => row.caption)).toEqual(["edited in B", "b caption"]);
    await saveAll(a);
    expect(created.size).toBe(2);
    expect(store.has(KEY)).toBe(false);
  }, 30_000);

  it("the last tab to change the batch keeps it", async () => {
    const a = await open();
    await addPhotos(a, ["a"]);
    const b = await open();
    await addPhotos(b, ["mine"]);
    expect(keptRows()?.map((row) => row.caption)).toEqual(["mine caption"]);
  }, 30_000);

  it("storage full after a save: the key is removed and nothing stale is offered", async () => {
    const a = await open();
    await addPhotos(a, ["a"]);
    expect(keptRows()).not.toBeNull();
    storageFull = true;
    await run(() => props(boxes(a)[0]).onChange({ target: { value: "not kept" } }));
    expect(store.has(KEY)).toBe(false);
    await close(a);
    storageFull = false;
    const again = await open();
    expect(buttons(again, "Restore")).toHaveLength(0);
  }, 30_000);

  it("a Write again running when the tab went: the earlier caption comes back with a note", async () => {
    const a = await open();
    await addPhotos(a, ["a"]);
    const raw = JSON.parse(store.get(KEY)!) as { rows: Record<string, unknown>[] };
    raw.rows[0] = { ...raw.rows[0], writeAgainLost: true };
    store.set(KEY, JSON.stringify(raw));
    await close(a);
    const again = await open();
    await restore(again);
    expect(captions(again)).toEqual(["a caption"]);
    expect(text(again)).toContain(BULK_WRITE_AGAIN_LOST_TEXT);
  }, 30_000);

  // Fix round 4: an already created row shows the stored post, not this press's time or kind.
  it("already created at another time: the row shows the stored time, scheduled", async () => {
    const a = await open();
    await addPhotos(a, ["a"]);
    const b = await open();
    await restore(b);
    await run(() => props(button(a, "Schedule all")).onClick({ currentTarget: null }));
    const stored = [...created.values()][0];
    expect(stored.status).toBe("scheduled");
    const timeField = () => findAll(b.node, (n) => String(n.attributes?.id ?? "").startsWith("bulk-when-"))[0];
    const later = "2030-01-01T15:00";
    await run(() => props(timeField()).onChange({ target: { value: later } }));
    await run(() => props(button(b, "Schedule all")).onClick({ currentTarget: null }));
    expect(created.size).toBe(1);
    expect(text(b)).toContain(`Scheduled. ${BULK_ALREADY_CREATED_NOTE}`);
    expect(props(timeField()).value).toBe(toDateTimeLocalValue(new Date(stored.scheduledFor!)));
  }, 30_000);

  it("saved as a draft, then Schedule all from another tab: the row says draft, with no time", async () => {
    const a = await open();
    await addPhotos(a, ["a"]);
    const b = await open();
    await restore(b);
    await saveAll(a);
    await run(() => props(button(b, "Schedule all")).onClick({ currentTarget: null }));
    expect(created.size).toBe(1);
    expect(text(b)).toContain(`Saved as a draft. ${BULK_ALREADY_CREATED_NOTE}`);
    expect(text(b)).not.toContain("Scheduled.");
  }, 30_000);
});
