import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * 2026-11-30: Add many puts up the leave guard while the batch holds items not
 * yet sent, and takes it down once every item is created.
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
import { confirmLeaveIfUnsent } from "@/lib/leaveWarning";
import { BulkPostsForm } from "./bulk-posts-form";

let root: Root;
let container: FakeNode;
let winListeners: Map<string, unknown>;
let docListeners: Map<string, unknown>;
let posts: number;
// R72: a POST answered only when the test says so, or refused (a 4xx: the row stays unsent).
let holdPosts: Promise<void> | null;
let refusePosts: boolean;

const fetchMock = vi.fn(async (input: unknown, init?: { method?: string }) => {
  const url = String(input);
  if (url.startsWith("/api/posts/scheduled-times")) return Response.json({ times: [], slots: [] });
  if (url === "/api/posts" && init?.method === "POST") {
    if (holdPosts) await holdPosts;
    if (refusePosts) return Response.json({ error: "This post was refused." }, { status: 400 });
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
function byId(id: string): FakeNode {
  const hit = findAll(container, (n) => n.attributes?.id === id)[0];
  if (!hit) throw new Error(`no #${id}`);
  return hit;
}
function button(label: string): FakeNode {
  const hit = findAll(container, (n) => n.nodeName === "BUTTON" && (n.textContent as string).trim() === label)[0];
  if (!hit) throw new Error(`no ${label} button`);
  return hit;
}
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
const guardUp = () => winListeners.has("beforeunload") && docListeners.has("click");

async function mount() {
  await act(async () => {
    root.render(createElement(ToastProvider, null, createElement(BulkPostsForm, { workspaceId: "ws-1" })));
  });
  await settle();
  await run(() => props(byId("bulk-ai-captions")).onChange({ target: { checked: false } }));
}
async function addTwoPhotos() {
  const photo = (name: string) => new File([name], `${name}.jpg`, { type: "image/jpeg" });
  await run(() => props(byId("bulk-files")).onChange({ target: { files: [photo("a"), photo("b")] } }));
  const boxes = findAll(container, (n) => n.nodeName === "TEXTAREA");
  for (const [index, box] of boxes.entries()) {
    await run(() => props(box).onChange({ target: { value: `Caption ${index}` } }));
  }
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const made = makeDocument();
  container = made.container;
  winListeners = new Map();
  docListeners = new Map();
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
    matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }),
    location: { href: "http://localhost/posts/bulk" },
    localStorage: { getItem: () => null, setItem() {} },
    confirm: () => false,
    addEventListener: (type: string, fn: unknown) => winListeners.set(type, fn),
    removeEventListener: (type: string, fn: unknown) => {
      if (winListeners.get(type) === fn) winListeners.delete(type);
    },
  });
  Object.assign(made.doc, {
    addEventListener: (type: string, fn: unknown) => docListeners.set(type, fn),
    removeEventListener: (type: string, fn: unknown) => {
      if (docListeners.get(type) === fn) docListeners.delete(type);
    },
  });
  posts = 0;
  holdPosts = null;
  refusePosts = false;
  root = createRoot(container as unknown as HTMLElement);
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

describe("Add many: the leave guard", () => {
  it("no items: no guard", async () => {
    await mount();
    expect(guardUp()).toBe(false);
  });

  it("items in the batch: the guard is up; every item saved: it is down", async () => {
    await mount();
    await addTwoPhotos();
    expect(guardUp()).toBe(true);
    await run(() => props(button("Save all as drafts")).onClick({ currentTarget: null }));
    expect(posts).toBe(2);
    expect(guardUp()).toBe(false);
  }, 15_000);

  // R72 publishing-flow L2, pages-a L1: mid-"Schedule all", a close, reload or
  // the account menu lost the rows not yet created without a question.
  it("while the batch sends with items left: close and reload ask, links don't, the menu does", async () => {
    let release = () => {};
    holdPosts = new Promise<void>((resolve) => {
      release = resolve;
    });
    await mount();
    await addTwoPhotos();
    await run(() => props(button("Save all as drafts")).onClick({ currentTarget: null }));
    expect(winListeners.has("beforeunload")).toBe(true);
    expect(docListeners.has("click")).toBe(false);
    expect(confirmLeaveIfUnsent()).toBe(false);
    release();
    await settle();
    expect(posts).toBe(2);
    expect(winListeners.has("beforeunload")).toBe(false);
    expect(docListeners.has("click")).toBe(false);
  }, 15_000);

  it("a failed send: the full guard is back", async () => {
    refusePosts = true;
    await mount();
    await addTwoPhotos();
    await run(() => props(button("Save all as drafts")).onClick({ currentTarget: null }));
    expect(posts).toBe(0);
    expect(guardUp()).toBe(true);
  }, 15_000);
});
