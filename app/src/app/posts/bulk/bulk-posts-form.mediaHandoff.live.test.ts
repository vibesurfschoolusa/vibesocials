import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * R111-N: "Schedule with Add many" on the Media page opens /posts/bulk?media=.
 * Once its rows are made the parameter leaves the address, so Back, a reload
 * or a restored tab open Add many without them: no fresh rows (with fresh
 * keys the server can't match), no second round of AI captions, and no second
 * set of posts. The page reads ?media= from the address it is opened on
 * (page.tsx), so each mount below gets the items only while the address
 * still names them.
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
vi.mock("@vercel/blob/client", () => ({
  upload: (key: string) => Promise.resolve({ url: `https://blob.example/${key}` }),
}));

import { makeDocument, type FakeNode } from "@/components/shell/fakeDom.testkit";
import { ToastProvider } from "@/components/ui/toast";
import { BulkPostsForm } from "./bulk-posts-form";

const MAX_AGE = 6 * 24 * 60 * 60 * 1000;
const item = (id: string) => ({
  id,
  storageLocation: `https://blob.example/${id}.jpg`,
  originalFilename: `${id}.jpg`,
  mimeType: "image/jpeg",
  sizeBytes: 10,
  baseCaption: "",
  perPlatformOverrides: null,
  createdAt: "2026-11-01T00:00:00.000Z",
  lastUsedAt: null,
});
const ITEMS = [item("m1"), item("m2")];

let root: Root;
let container: FakeNode;
let store: Map<string, string>;
/** The page's address, as the browser holds it. */
let address: string;
let replaced: string[];
let captionAsks: number;
/** The fake server: the keys it made a post for. */
let created: Set<string>;

const fetchMock = vi.fn(async (input: unknown, init?: { method?: string; body?: unknown }) => {
  const url = String(input);
  if (url === "/api/posts/auto-caption") {
    captionAsks += 1;
    return Response.json({ caption: "Waves at sunrise" });
  }
  if (url.startsWith("/api/posts/scheduled-times")) return Response.json({ times: [], slots: [] });
  if (url === "/api/posts" && init?.method === "POST") {
    const key = (JSON.parse(String(init.body)) as { clientKey?: string }).clientKey ?? `no-key-${created.size}`;
    created.add(key);
    return Response.json({ postJob: { id: `post-${created.size}` } });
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
function button(label: string): FakeNode {
  const hit = findAll(container, (n) => n.nodeName === "BUTTON" && (n.textContent as string).trim() === label)[0];
  if (!hit) throw new Error(`no ${label} button`);
  return hit;
}
const rows = () => findAll(container, (n) => n.nodeName === "TEXTAREA" && String(n.attributes?.id ?? "").startsWith("bulk-caption-"));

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

/** Opens Add many on the current address: the items come only while it names them (page.tsx). */
async function open() {
  const named = new URL(address).searchParams.has("media");
  root = createRoot(container as unknown as HTMLElement);
  await act(async () => {
    root.render(
      createElement(
        ToastProvider,
        null,
        createElement(BulkPostsForm, {
          workspaceId: "ws-1",
          draftUserId: "user-1",
          keptUploadMaxAgeMs: MAX_AGE,
          initialMedia: named ? (ITEMS as never) : [],
        }),
      ),
    );
  });
  await settle();
}
/** Back, a reload or a restored tab. */
async function reopen() {
  await act(async () => root.unmount());
  await open();
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const made = makeDocument();
  container = made.container;
  store = new Map();
  address = "http://localhost/posts/bulk?media=m1,m2#top";
  replaced = [];
  captionAsks = 0;
  created = new Set();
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
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, value),
      removeItem: (key: string) => void store.delete(key),
      get length() {
        return store.size;
      },
      key: (index: number) => [...store.keys()][index] ?? null,
    },
    matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }),
    location: {
      get href() {
        return address;
      },
    },
    history: {
      state: null,
      replaceState: (_state: unknown, _title: string, next: string) => {
        replaced.push(next);
        address = new URL(next, address).href;
      },
    },
    confirm: () => false,
    addEventListener() {},
    removeEventListener() {},
  });
  Object.assign(made.doc, { addEventListener() {}, removeEventListener() {} });
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

describe("Add many from Media: ?media= leaves the address once its rows are made", () => {
  it("the rows are made, and the address keeps everything but ?media=", async () => {
    await open();
    expect(rows()).toHaveLength(2);
    expect(replaced).toEqual(["/posts/bulk#top"]);
  });

  it("Back or a reload: no handed-over rows and no second round of captions", async () => {
    await open();
    expect(rows()).toHaveLength(2);
    const asked = captionAsks;
    await reopen();
    expect(rows()).toHaveLength(0);
    expect(captionAsks).toBe(asked);
  });

  it("Schedule all, then Back or a reload: no new rows, and nothing more is posted", async () => {
    await open();
    await run(() => props(button("Schedule all")).onClick({ currentTarget: null }));
    expect(created.size).toBe(2);
    await reopen();
    expect(rows()).toHaveLength(0);
    expect(findAll(container, (n) => n.nodeName === "BUTTON" && (n.textContent as string).trim() === "Restore")).toHaveLength(0);
    expect(created.size).toBe(2);
  }, 30_000);
});
