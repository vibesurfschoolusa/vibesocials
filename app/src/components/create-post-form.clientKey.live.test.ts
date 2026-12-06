import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * R111-N, on the mounted Create page: Back, a reload or a restored tab never
 * sends the same post again.
 * - Opened from Media (?mediaItemId=), the item's address is dropped once it is
 *   attached, so Back, a reload or a restored tab open Create empty.
 * - Each post carries a key, the same for the life of one draft (it is kept
 *   with the draft, so a restored draft sends it again) and new after a
 *   successful send or a discard. The fake server below keeps the server's
 *   rule: a key it has seen creates nothing and answers with the stored post.
 */

vi.mock("next/link", async () => {
  const { createElement: h } = await import("react");
  return { default: ({ href, children, ...rest }: { href: string; children: unknown }) => h("a", { href, ...rest }, children as never) };
});
// As the app router does, a replaced address is what the page reads next.
const query = vi.hoisted(() => ({ search: "" }));
vi.mock("next/navigation", () => ({ useSearchParams: () => new URLSearchParams(query.search) }));
vi.mock("@/hooks/useConnections", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/hooks/useConnections")>()),
  useConnections: () => ({
    connections: [
      { platform: "x", connected: true },
      { platform: "linkedin", connected: true },
    ],
    loading: false,
    error: null,
    reload: () => {},
  }),
}));
vi.mock("@vercel/blob/client", () => ({
  upload: (key: string) => Promise.resolve({ url: `https://blob.example/${key}` }),
}));

import { makeDocument, type FakeNode } from "@/components/shell/fakeDom.testkit";
import { ToastProvider } from "@/components/ui/toast";
import { createDraftKey, type CreateDraft } from "@/lib/createDraft";
import { CreatePostForm } from "./create-post-form";

const KEY = createDraftKey("ws-1", "u-1");
const PHOTO = {
  id: "item-1",
  storageLocation: "https://blob.example/media/ws-1/item-1.jpg",
  originalFilename: "beach.jpg",
  mimeType: "image/jpeg",
  sizeBytes: 1000,
  baseCaption: "From the library",
  perPlatformOverrides: null,
  createdAt: "2026-11-01T00:00:00.000Z",
  lastUsedAt: null,
};

type Stored = { status: string; scheduledFor: string | null; awaitingApproval: boolean };

let root: Root;
let container: FakeNode;
let body: FakeNode;
let store: Map<string, string>;
let replaced: { state: unknown; url: string }[];
/** The live address when it differs from what the page reads (Next restored a cached page). */
let liveAddress: string | null;
let mediaFetches: number;
/** The fake server: the post each key made. */
let created: Map<string, Stored>;
let postBodies: Record<string, unknown>[];
/** The next answer: an error status (nothing made), or one that never comes (the page reloads first). */
let refuseNext: number | null;
let holdNext: boolean;
/** The next post is made, then its answer is lost (the connection drops). */
let loseNext: boolean;

const fetchMock = vi.fn(async (input: unknown, init?: { method?: string; body?: unknown }) => {
  const url = String(input);
  if (url === "/api/posts" && init?.method === "POST") {
    const sent = JSON.parse(String(init.body)) as Record<string, unknown>;
    postBodies.push(sent);
    if (refuseNext !== null) {
      const status = refuseNext;
      refuseNext = null;
      return Response.json({ error: "Something went wrong." }, { status });
    }
    const key = typeof sent.clientKey === "string" ? sent.clientKey : null;
    const existing = key ? created.get(key) : undefined;
    if (existing) {
      return Response.json({
        alreadyCreated: true,
        existing,
        postJob: { id: "job-1" },
        postJobId: "job-1",
        results: [],
        message: "This post was already created, so nothing new was made. Open the Queue to see it.",
      });
    }
    created.set(key ?? `no-key-${created.size}`, {
      status: sent.draft ? "draft" : typeof sent.scheduledFor === "string" ? "scheduled" : "in_progress",
      scheduledFor: typeof sent.scheduledFor === "string" ? sent.scheduledFor : null,
      awaitingApproval: false,
    });
    if (holdNext) {
      holdNext = false;
  loseNext = false;
      await new Promise<never>(() => {});
    }
    if (loseNext) {
      loseNext = false;
      throw new TypeError("Failed to fetch");
    }
    return Response.json({ postJob: { id: "job-1" } }, { status: 201 });
  }
  if (url.startsWith("/api/media/item-1")) {
    mediaFetches += 1;
    return Response.json({ item: PHOTO });
  }
  return Response.json({});
});

function find(node: FakeNode, test: (n: FakeNode) => boolean): FakeNode | null {
  if (test(node)) return node;
  for (const child of node.childNodes) {
    const hit = find(child, test);
    if (hit) return hit;
  }
  return null;
}
function props(node: FakeNode): Record<string, (arg?: unknown) => unknown> {
  const key = Object.keys(node).find((k) => k.startsWith("__reactProps$"));
  return node[key as string] as Record<string, (arg?: unknown) => unknown>;
}
function byId(id: string): FakeNode {
  const hit = find(container, (n) => n.attributes?.id === id);
  if (!hit) throw new Error(`no #${id}`);
  return hit;
}
async function settle() {
  for (let i = 0; i < 6; i += 1) {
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
async function afterSaveWait() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 650));
  });
}
function button(text: string): FakeNode {
  const hit = find(container, (n) => n.nodeName === "BUTTON" && (n.textContent as string).trim() === text);
  if (!hit) throw new Error(`no button ${text}`);
  return hit;
}

const pageSays = (text: string) => (body.textContent as string).includes(text);
const offerShown = () => pageSays("You have an unsent post from");
const captionValue = () => (props(byId("post-caption")) as unknown as { value: string }).value;
const typeCaption = (value: string) => run(() => props(byId("post-caption")).onChange({ target: { value } }));
const kept = () => (store.has(KEY) ? (JSON.parse(store.get(KEY) as string) as CreateDraft & { clientKey?: string }) : null);
const keysSent = () => postBodies.map((sent) => sent.clientKey);
const saveDraft = async () => {
  await run(() => props(button("Save draft")).onClick());
  await run(() => props(byId("create-post-form")).onSubmit({ preventDefault() {} }));
};

async function mount() {
  await act(async () => {
    root.render(
      createElement(ToastProvider, null, createElement(CreatePostForm, { workspaceId: "ws-1", draftUserId: "u-1" })),
    );
  });
  await settle();
}
/** Back, a reload or a restored tab: the page is made again from the address it now has. */
async function reload() {
  await act(async () => root.unmount());
  root = createRoot(container as unknown as HTMLElement);
  await mount();
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const made = makeDocument();
  container = made.container;
  body = made.doc.body as FakeNode;
  store = new Map();
  replaced = [];
  liveAddress = null;
  mediaFetches = 0;
  created = new Map();
  postBodies = [];
  refuseNext = null;
  holdNext = false;
  query.search = "";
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
  const view = made.doc.defaultView as unknown as Record<string, unknown>;
  Object.assign(view, {
    matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }),
    location: {
      get href() {
        return liveAddress ?? `http://localhost/posts/new${query.search ? `?${query.search}` : ""}`;
      },
    },
    history: {
      // Next's own entry state, which its patched replaceState passes straight through.
      state: { __NA: true },
      replaceState: (state: unknown, _title: string, next: string) => {
        replaced.push({ state, url: next });
        liveAddress = null;
        query.search = new URL(next, "http://localhost").search.replace(/^\?/, "");
      },
    },
    confirm: () => false,
    setTimeout: (step: () => void, ms?: number) => setTimeout(step, ms),
    clearTimeout: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
    addEventListener() {},
    removeEventListener() {},
    localStorage: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, value),
      removeItem: (key: string) => void store.delete(key),
      get length() {
        return store.size;
      },
      key: (index: number) => [...store.keys()][index] ?? null,
    },
  });
  const createNode = made.doc.createElement as (tag: string) => FakeNode;
  Object.assign(made.doc, {
    addEventListener() {},
    removeEventListener() {},
    createElement: (tag: string) =>
      Object.assign(createNode(tag), {
        scrollIntoView() {},
        focus() {},
        querySelector: () => null,
        querySelectorAll: () => [],
        setCustomValidity() {},
        checkValidity: () => true,
        ...(tag === "select" ? { options: [] } : {}),
      }),
  });
  vi.stubGlobal("HTMLElement", class {});
  vi.stubGlobal("Node", class {});
  root = createRoot(container as unknown as HTMLElement);
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

describe("Create from Media: the address's item is dropped once attached", () => {
  it("attached: ?mediaItemId= is gone from the address, the rest of it stays, and the item stays attached", async () => {
    query.search = "mediaItemId=item-1&utm=x";
    await mount();
    expect(pageSays("beach.jpg")).toBe(true);
    expect(replaced).toEqual([{ state: null, url: "/posts/new?utm=x" }]);
    await typeCaption("A new caption");
    expect(pageSays("beach.jpg")).toBe(true);
  });

  it("after Save draft, Back or a reload opens Create empty: no item and no caption come back", async () => {
    query.search = "mediaItemId=item-1";
    await mount();
    await saveDraft();
    expect(postBodies).toHaveLength(1);
    await reload();
    expect(pageSays("beach.jpg")).toBe(false);
    expect(captionValue()).toBe("");
    await saveDraft();
    expect(postBodies).toHaveLength(1);
  }, 15_000);

  it("a cached page that still reads ?mediaItemId= on a cleaned address: nothing is attached", async () => {
    query.search = "mediaItemId=item-1";
    liveAddress = "http://localhost/posts/new";
    await mount();
    expect(mediaFetches).toBe(0);
    expect(pageSays("beach.jpg")).toBe(false);
    expect(replaced).toEqual([]);
  });

  it("opened from Media with a kept draft: the offer still shows and the kept draft is not replaced", async () => {
    store.set(KEY, JSON.stringify({ savedAt: Date.now(), caption: "Old post", overrides: null, deselected: [], media: null }));
    query.search = "mediaItemId=item-1";
    await mount();
    expect(offerShown()).toBe(true);
    await afterSaveWait();
    expect(kept()?.caption).toBe("Old post");
  });
});

describe("Create's key: one per draft", () => {
  it("is sent with the post, in the server's form", async () => {
    await mount();
    await typeCaption("Surf lesson today");
    await saveDraft();
    expect(keysSent()).toHaveLength(1);
    expect(keysSent()[0]).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
  }, 15_000);

  it("a retry after a failed send carries the same key", async () => {
    await mount();
    await typeCaption("Surf lesson today");
    refuseNext = 500;
    await saveDraft();
    await saveDraft();
    expect(keysSent()).toHaveLength(2);
    expect(keysSent()[0]).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
    expect(keysSent()[1]).toBe(keysSent()[0]);
    expect(created.size).toBe(1);
  }, 15_000);

  it("is kept with the draft, and a restored draft sends it", async () => {
    await mount();
    await typeCaption("Surf lesson today");
    await afterSaveWait();
    const key = kept()?.clientKey;
    expect(key).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
    await reload();
    await run(() => props(button("Restore")).onClick());
    await saveDraft();
    expect(keysSent()).toEqual([key]);
  }, 15_000);

  it("a new key after a successful send", async () => {
    await mount();
    await typeCaption("First post");
    await saveDraft();
    await typeCaption("Second post");
    await saveDraft();
    expect(keysSent()).toHaveLength(2);
    expect(keysSent()[1]).not.toBe(keysSent()[0]);
    expect(created.size).toBe(2);
  }, 15_000);

  it("a new key after the kept draft is discarded", async () => {
    store.set(
      KEY,
      JSON.stringify({ savedAt: Date.now(), caption: "Old post", overrides: null, deselected: [], media: null, clientKey: "kept-key" }),
    );
    created.set("kept-key", { status: "draft", scheduledFor: null, awaitingApproval: false });
    await mount();
    await run(() => props(button("Discard")).onClick());
    await typeCaption("A new post");
    await saveDraft();
    expect(keysSent()).toHaveLength(1);
    expect(keysSent()[0]).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
    expect(keysSent()[0]).not.toBe("kept-key");
    expect(created.size).toBe(2);
  }, 15_000);
});

describe("Create: a lost answer, then sending again, makes one post", () => {
  it("says sending again is safe, and the second press finds the post", async () => {
    await mount();
    await typeCaption("Surf lesson today");
    loseNext = true;
    await saveDraft();
    expect(pageSays("Send it again: if it was saved, it won't be posted twice.")).toBe(true);
    expect(captionValue()).toBe("Surf lesson today");
    await saveDraft();
    expect(keysSent()).toHaveLength(2);
    expect(keysSent()[1]).toBe(keysSent()[0]);
    expect(created.size).toBe(1);
    expect(pageSays("It is saved as a draft.")).toBe(true);
  }, 15_000);
});

describe("Create's key: a different post gets a new one (fix round 2)", () => {
  it("a lost answer that saved, then the caption cleared and a new post written: the new post is made", async () => {
    await mount();
    await typeCaption("Surf lesson today");
    loseNext = true;
    await saveDraft();
    await typeCaption("");
    await typeCaption("Another post");
    await saveDraft();
    expect(keysSent()).toHaveLength(2);
    expect(keysSent()[1]).not.toBe(keysSent()[0]);
    expect(created.size).toBe(2);
    expect(pageSays("This post was already created")).toBe(false);
  }, 15_000);

  it("a lost answer that saved, then the photo removed and a new post written: the new post is made", async () => {
    query.search = "mediaItemId=item-1";
    await mount();
    await typeCaption("My own words");
    loseNext = true;
    await saveDraft();
    await run(() => props(button("Use a different file instead")).onClick());
    expect(pageSays("beach.jpg")).toBe(false);
    await typeCaption("A post without a photo");
    await saveDraft();
    expect(keysSent()).toHaveLength(2);
    expect(keysSent()[1]).not.toBe(keysSent()[0]);
    expect(created.size).toBe(2);
    expect(pageSays("This post was already created")).toBe(false);
  }, 15_000);

  it("a lost answer, then the same post edited and sent: the same key, and it says the post exists", async () => {
    await mount();
    await typeCaption("Surf lesson today");
    loseNext = true;
    await saveDraft();
    await typeCaption("Surf lesson today, edited");
    await saveDraft();
    expect(keysSent()[1]).toBe(keysSent()[0]);
    expect(created.size).toBe(1);
    expect(pageSays("This post was already created")).toBe(true);
  }, 15_000);
});

describe("Create: a reload during a send, then Restore and send again, makes one post", () => {
  it("the send landed: the restored draft's press says it exists and clears the kept draft", async () => {
    await mount();
    await typeCaption("Surf lesson today");
    await afterSaveWait();
    holdNext = true;
    await saveDraft();
    // The page is reloaded while the answer is on its way.
    await reload();
    expect(offerShown()).toBe(true);
    await run(() => props(button("Restore")).onClick());
    await saveDraft();
    expect(postBodies).toHaveLength(2);
    expect(created.size).toBe(1);
    expect(pageSays("This post was already created")).toBe(true);
    await afterSaveWait();
    expect(store.has(KEY)).toBe(false);
    await reload();
    expect(offerShown()).toBe(false);
  }, 15_000);
});

describe("Create: an already created post is shown as it is stored", () => {
  async function pressFor(stored: Stored) {
    await mount();
    await typeCaption("Surf lesson today");
    await afterSaveWait();
    const key = kept()?.clientKey as string;
    created.set(key, stored);
    await saveDraft();
    expect(created.size).toBe(1);
  }

  it("scheduled: its own time, not the press's kind", async () => {
    const at = "2030-01-02T15:00:00.000Z";
    await pressFor({ status: "scheduled", scheduledFor: at, awaitingApproval: false });
    const when = new Date(at).toLocaleString(undefined, {
      weekday: "short",
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    });
    expect(pageSays(`It is scheduled for ${when}.`)).toBe(true);
    expect(pageSays("Draft saved")).toBe(false);
    expect(find(container, (n) => n.nodeName === "A" && n.attributes?.href === "/queue")).not.toBeNull();
    await afterSaveWait();
    expect(store.has(KEY)).toBe(false);
  }, 15_000);

  it("a draft", async () => {
    await pressFor({ status: "draft", scheduledFor: null, awaitingApproval: false });
    expect(pageSays("It is saved as a draft.")).toBe(true);
    await afterSaveWait();
    expect(store.has(KEY)).toBe(false);
  }, 15_000);

  it("held for approval", async () => {
    await pressFor({ status: "scheduled", scheduledFor: "2030-01-02T15:00:00.000Z", awaitingApproval: true });
    expect(pageSays("It is waiting for an owner's approval")).toBe(true);
    expect(pageSays("It is scheduled for")).toBe(false);
    await afterSaveWait();
    expect(store.has(KEY)).toBe(false);
  }, 15_000);

  it("published", async () => {
    await pressFor({ status: "completed", scheduledFor: null, awaitingApproval: false });
    expect(pageSays("It was published.")).toBe(true);
    expect(pageSays("Draft saved")).toBe(false);
    expect(find(container, (n) => n.nodeName === "A" && n.attributes?.href === "/activity")).not.toBeNull();
    await afterSaveWait();
    expect(store.has(KEY)).toBe(false);
  }, 15_000);

  it("cancelled: it says so, and links to Activity, which lists cancelled posts", async () => {
    await pressFor({ status: "cancelled", scheduledFor: "2030-01-02T15:00:00.000Z", awaitingApproval: false });
    expect(pageSays("It was cancelled, so it won't publish.")).toBe(true);
    expect(find(container, (n) => n.nodeName === "A" && n.attributes?.href === "/activity")).not.toBeNull();
    await afterSaveWait();
    expect(store.has(KEY)).toBe(false);
  }, 15_000);
});
