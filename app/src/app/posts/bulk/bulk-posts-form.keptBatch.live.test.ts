import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * R105-A: Add many keeps the unsent batch in this browser, so a tab iOS
 * reloads in the background comes back with its uploads, captions and times.
 * Rows still uploading are not kept and are counted; sent rows leave the kept
 * batch as they go; Discard clears it; another workspace or person sees none.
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
const uploads = vi.hoisted(() => ({ hang: new Set<string>(), failOnce: new Set<string>() }));
vi.mock("@vercel/blob/client", () => ({
  upload: (key: string, file: File) => {
    if (uploads.failOnce.delete(file.name)) return Promise.reject(new Error("network"));
    return uploads.hang.has(file.name) ? new Promise(() => {}) : Promise.resolve({ url: `https://blob.example/${key}` });
  },
}));

vi.mock("@/lib/captureVideoFrame", () => ({
  captureVideoFrame: (_source: unknown, timeMs: number) =>
    Promise.resolve(new File(["frame"], `frame-${timeMs}.jpg`, { type: "image/jpeg" })),
}));

import { makeDocument, type FakeNode } from "@/components/shell/fakeDom.testkit";
import { ToastProvider } from "@/components/ui/toast";
import { bulkDraftKey } from "@/lib/bulkDraft";
import { BulkPostsForm } from "./bulk-posts-form";

const DAY = 24 * 60 * 60 * 1000;
const TOO_OLD = "Posts you kept in Add many here were too old to restore. Add them again.";
const SOME_NOT_KEPT = "Some posts from this batch couldn't be kept (too old, or not finished uploading). Add those again.";
const LEGACY_COVERS = "Some covers aren't back: choose them again on their posts.";
const MAX_AGE = 6 * DAY;
const KEY = bulkDraftKey("ws-1", "user-1");

let root: Root;
let container: FakeNode;
let winListeners: Map<string, unknown>;
let store: Map<string, string>;
let storageThrows: boolean;
let posts: number;
// From this POST on (1-based), the answer is a refusal, or never comes.
let refuseFrom: number;
let hangFrom: number;
let sentBodies: Record<string, unknown>[];

const fetchMock = vi.fn(async (input: unknown, init?: { method?: string }) => {
  const url = String(input);
  if (url.startsWith("/api/posts/scheduled-times")) return Response.json({ times: [], slots: [] });
  if (url === "/api/posts" && init?.method === "POST") {
    sentBodies.push(JSON.parse(String((init as { body?: unknown }).body)) as Record<string, unknown>);
    const attempt = posts + 1;
    if (attempt >= hangFrom) return new Promise<Response>(() => {});
    if (attempt >= refuseFrom) return Response.json({ error: "This post was refused." }, { status: 400 });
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
function buttons(label: string): FakeNode[] {
  return findAll(container, (n) => n.nodeName === "BUTTON" && (n.textContent as string).trim() === label);
}
function button(label: string): FakeNode {
  const hit = buttons(label)[0];
  if (!hit) throw new Error(`no ${label} button`);
  return hit;
}
const text = () => container.textContent as string;
const captions = () => findAll(container, (n) => n.nodeName === "TEXTAREA").map((n) => props(n).value as unknown as string);
const kept = () => {
  const raw = store.get(KEY);
  return raw ? (JSON.parse(raw) as { rows: { caption: string; uncertain: boolean }[]; notKept: number }) : null;
};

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

async function mount(workspaceId = "ws-1", draftUserId = "user-1") {
  await act(async () => {
    root.render(
      createElement(
        ToastProvider,
        null,
        createElement(BulkPostsForm, { workspaceId, draftUserId, keptUploadMaxAgeMs: MAX_AGE }),
      ),
    );
  });
  await settle();
}
/** The tab reloaded: the page goes, and a new one opens on the same browser storage. */
async function reload(workspaceId = "ws-1", draftUserId = "user-1") {
  await act(async () => root.unmount());
  root = createRoot(container as unknown as HTMLElement);
  await mount(workspaceId, draftUserId);
}
async function addPhotos(names: string[]) {
  const files = names.map((name) => new File([name], `${name}.jpg`, { type: "image/jpeg" }));
  await run(() => props(byId("bulk-files")).onChange({ target: { files } }));
  const boxes = findAll(container, (n) => n.nodeName === "TEXTAREA");
  for (const [index, box] of boxes.entries()) {
    await run(() => props(box).onChange({ target: { value: `Caption ${index}` } }));
  }
}

beforeEach(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const made = makeDocument();
  container = made.container;
  winListeners = new Map();
  store = new Map();
  storageThrows = false;
  uploads.hang.clear();
  uploads.failOnce.clear();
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
  const localStorage = {
    getItem: (key: string) => (key.startsWith("vs:bulk-draft:") ? (store.get(key) ?? null) : null),
    setItem: (key: string, value: string) => void store.set(key, value),
    removeItem: (key: string) => void store.delete(key),
    get length() {
      return store.size;
    },
    key: (index: number) => [...store.keys()][index] ?? null,
  };
  Object.defineProperty(made.doc.defaultView as object, "localStorage", {
    configurable: true,
    get() {
      if (storageThrows) throw new Error("SecurityError: storage is blocked");
      return localStorage;
    },
  });
  Object.assign(made.doc.defaultView as object, {
    matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }),
    location: { href: "http://localhost/posts/bulk" },
    confirm: () => false,
    addEventListener: (type: string, fn: unknown) => winListeners.set(type, fn),
    removeEventListener: (type: string, fn: unknown) => {
      if (winListeners.get(type) === fn) winListeners.delete(type);
    },
  });
  Object.assign(made.doc, { addEventListener() {}, removeEventListener() {} });
  posts = 0;
  sentBodies = [];
  refuseFrom = Number.POSITIVE_INFINITY;
  hangFrom = Number.POSITIVE_INFINITY;
  root = createRoot(container as unknown as HTMLElement);
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

async function aiOff() {
  await run(() => props(byId("bulk-ai-captions")).onChange({ target: { checked: false } }));
}

describe("Add many: the unsent batch is kept in this browser", () => {
  it("finished uploads come back after a reload, with their captions, on Restore", async () => {
    await mount();
    await aiOff();
    await addPhotos(["a", "b"]);
    expect(kept()?.rows.map((row) => row.caption)).toEqual(["Caption 0", "Caption 1"]);
    await reload();
    expect(captions()).toEqual([]);
    expect(text()).toContain("You have unsent posts from Add many, kept at");
    await run(() => props(button("Restore")).onClick());
    expect(captions()).toEqual(["Caption 0", "Caption 1"]);
    expect(text()).toContain("Your unsent posts are back.");
    expect(buttons("Restore")).toHaveLength(0);
    // The leave warning is as before: restored rows are unsent rows.
    expect(winListeners.has("beforeunload")).toBe(true);
  }, 20_000);

  // R107-A: said as one fact, without a number.
  it("a row still uploading is not brought back, and the page says some posts couldn't be kept", async () => {
    uploads.hang.add("b.jpg");
    await mount();
    await aiOff();
    await addPhotos(["a", "b"]);
    expect(kept()).toMatchObject({ someNotKept: true });
    await reload();
    expect(text()).toContain("You have an unsent post from Add many");
    expect(text()).toContain(SOME_NOT_KEPT);
    await run(() => props(button("Restore")).onClick());
    expect(captions()).toEqual(["Caption 0"]);
    expect(text()).toContain(`Your unsent post is back. ${SOME_NOT_KEPT}`);
  }, 20_000);

  it("sent rows leave the kept batch as they go; a reload after 3 of 5 sent brings back only the 2", async () => {
    refuseFrom = 4;
    await mount();
    await aiOff();
    await addPhotos(["a", "b", "c", "d", "e"]);
    await run(() => props(button("Save all as drafts")).onClick({ currentTarget: null }));
    expect(posts).toBe(3);
    expect(kept()?.rows.map((row) => row.caption)).toEqual(["Caption 3", "Caption 4"]);
    await reload();
    await run(() => props(button("Restore")).onClick());
    expect(captions()).toEqual(["Caption 3", "Caption 4"]);
  }, 30_000);

  it("a row whose send is under way is kept as one whose answer was unclear, never sent again on its own", async () => {
    hangFrom = 2;
    await mount();
    await aiOff();
    await addPhotos(["a", "b"]);
    await run(() => props(button("Save all as drafts")).onClick({ currentTarget: null }));
    expect(kept()?.rows).toEqual([expect.objectContaining({ caption: "Caption 1", uncertain: true })]);
  }, 20_000);

  it("every row sent: nothing is kept", async () => {
    await mount();
    await aiOff();
    await addPhotos(["a", "b"]);
    await run(() => props(button("Save all as drafts")).onClick({ currentTarget: null }));
    expect(posts).toBe(2);
    expect(store.has(KEY)).toBe(false);
  }, 20_000);

  it("Discard clears it", async () => {
    await mount();
    await aiOff();
    await addPhotos(["a"]);
    await reload();
    await run(() => props(button("Discard")).onClick());
    expect(store.has(KEY)).toBe(false);
    expect(captions()).toEqual([]);
    expect(buttons("Restore")).toHaveLength(0);
  }, 20_000);

  it("another workspace or another person sees nothing", async () => {
    await mount();
    await aiOff();
    await addPhotos(["a"]);
    await reload("ws-2", "user-1");
    expect(buttons("Restore")).toHaveLength(0);
    await reload("ws-1", "user-2");
    expect(buttons("Restore")).toHaveLength(0);
    expect(store.has(KEY)).toBe(true);
  }, 20_000);

  // R106-A: every row too old: the batch goes, and the page says so once.
  it("a batch whose every row is older than the limit is dropped, and the page says so", async () => {
    await mount();
    await aiOff();
    await addPhotos(["a", "b"]);
    const raw = JSON.parse(store.get(KEY)!) as { rows: { uploadedAt: number }[] };
    for (const one of raw.rows) one.uploadedAt = Date.now() - MAX_AGE - 60_000;
    store.set(KEY, JSON.stringify(raw));
    await reload();
    expect(buttons("Restore")).toHaveLength(0);
    expect(store.has(KEY)).toBe(false);
    expect(text()).toContain(TOO_OLD);
  }, 20_000);

  // R106-A: only the rows past the limit go; the rest come back. R107-A: said without a number.
  it("a mixed-age batch: the newer rows come back, the old ones are said to be too old", async () => {
    await mount();
    await aiOff();
    await addPhotos(["a", "b"]);
    const raw = JSON.parse(store.get(KEY)!) as { rows: { uploadedAt: number }[] };
    raw.rows[0].uploadedAt = Date.now() - MAX_AGE - 60_000;
    store.set(KEY, JSON.stringify(raw));
    await reload();
    expect(text()).toContain(SOME_NOT_KEPT);
    await run(() => props(button("Restore")).onClick());
    expect(captions()).toEqual(["Caption 1"]);
    expect(text()).toContain(`Your unsent post is back. ${SOME_NOT_KEPT}`);
  }, 20_000);

  it("storage that can't be reached: the page works and nothing is kept", async () => {
    storageThrows = true;
    await mount();
    await aiOff();
    await addPhotos(["a", "b"]);
    expect(captions()).toEqual(["Caption 0", "Caption 1"]);
    expect(store.size).toBe(0);
    await run(() => props(button("Save all as drafts")).onClick({ currentTarget: null }));
    expect(posts).toBe(2);
  }, 20_000);

  // Fix round 1: a video's cover, as a kept batch from an earlier page holds it.
  function keptVideo(cover: unknown) {
    const now = Date.now();
    return {
      id: "kept-video",
      fileName: "v.mp4",
      mimeType: "video/mp4",
      blob: { url: "https://blob.example/v.mp4", filename: "v.mp4", mimeType: "video/mp4", sizeBytes: 1000 },
      uploadedAt: now - 60_000,
      mediaItemId: null,
      caption: "Video caption",
      captionStatus: "done",
      captionError: null,
      altText: "",
      altTextAsked: false,
      durationSec: 12,
      videoWidth: 1080,
      cover,
      when: "",
      whenSetByHand: false,
      uncertain: false,
      uncertainMode: null,
    };
  }
  /** A batch in the format of the release before per-row covers: counts on the batch. */
  const keptBatchOf = (rows: unknown[], coversLost: number) =>
    JSON.stringify({
      savedAt: Date.now() - 60_000,
      rows,
      notKept: 0,
      coversLost,
      batch: { deselected: [], youtubePrivacy: "public", googleMetadata: { postType: "update" }, timeOfDay: "18:00", everyDays: 1, firstDay: "", useSlots: false },
    });

  it("a legacy batch's file cover (not uploaded until the send) comes back as the default, and the lines say so", async () => {
    store.set(KEY, keptBatchOf([keptVideo({ kind: "default" })], 1));
    await mount();
    expect(text()).toContain(LEGACY_COVERS);
    await run(() => props(button("Restore")).onClick());
    expect(text()).toContain(`Your unsent post is back. ${LEGACY_COVERS}`);
    await run(() => props(button("Save all as drafts")).onClick({ currentTarget: null }));
    expect(posts).toBe(1);
    expect(sentBodies[0]).not.toHaveProperty("cover");
  }, 20_000);

  it("a cover picked from the video's frames comes back as that frame and is sent with it", async () => {
    store.set(KEY, keptBatchOf([keptVideo({ kind: "frame", timeMs: 2500 })], 0));
    await mount();
    await run(() => props(button("Restore")).onClick());
    expect(text()).toContain("Your unsent post is back.");
    expect(text()).not.toContain("chosen from a file");
    await run(() => props(button("Save all as drafts")).onClick({ currentTarget: null }));
    expect(posts).toBe(1);
    expect(sentBodies[0].cover).toMatchObject({ timeMs: 2500, imageUrl: expect.stringContaining("https://blob.example/") });
  }, 20_000);

  // R106-A fix round 2: a row's age is its file's, so it survives Restore; only a new upload starts it again.
  it("a restored row keeps its original upload time", async () => {
    await mount();
    await aiOff();
    await addPhotos(["a"]);
    const firstAt = (JSON.parse(store.get(KEY)!) as { rows: { uploadedAt: number }[] }).rows[0].uploadedAt;
    const later = vi.spyOn(Date, "now").mockReturnValue(firstAt + 3 * 24 * 60 * 60 * 1000);
    try {
      await reload();
      await run(() => props(button("Restore")).onClick());
      await run(() => props(findAll(container, (n) => n.nodeName === "TEXTAREA")[0]).onChange({ target: { value: "Edited later" } }));
      const kept = JSON.parse(store.get(KEY)!) as { rows: { uploadedAt: number; caption: string }[] };
      expect(kept.rows[0]).toMatchObject({ caption: "Edited later", uploadedAt: firstAt });
    } finally {
      later.mockRestore();
    }
  }, 20_000);

  it("a file uploaded again (Retry after a failed upload) gets the new upload's time", async () => {
    uploads.failOnce.add("a.jpg");
    await mount();
    await aiOff();
    await addPhotos(["a"]);
    expect(store.has(KEY)).toBe(false);
    const retryAt = Date.now() + 60 * 60 * 1000;
    const later = vi.spyOn(Date, "now").mockReturnValue(retryAt);
    try {
      await run(() => props(button("Retry")).onClick());
      await run(() => props(findAll(container, (n) => n.nodeName === "TEXTAREA")[0]).onChange({ target: { value: "Retried" } }));
      const kept = JSON.parse(store.get(KEY)!) as { rows: { uploadedAt: number }[] };
      expect(kept.rows[0].uploadedAt).toBe(retryAt);
    } finally {
      later.mockRestore();
    }
  }, 20_000);

  // R106-A fix round 2: another workspace's page sweeps it to a marker; its own page still says so once.
  it("an all-old batch swept from another workspace's page is still said on its own page, once", async () => {
    await mount();
    await aiOff();
    await addPhotos(["a", "b"]);
    const raw = JSON.parse(store.get(KEY)!) as { rows: { uploadedAt: number }[] };
    for (const one of raw.rows) one.uploadedAt = Date.now() - MAX_AGE - 60_000;
    store.set(KEY, JSON.stringify(raw));
    await reload("ws-2", "user-1");
    expect(store.get(KEY)).not.toContain("blob.example");
    await reload("ws-1", "user-1");
    expect(text()).toContain(TOO_OLD);
    expect(store.has(KEY)).toBe(false);
    await reload("ws-1", "user-1");
    expect(text()).not.toContain("too old to restore");
  }, 20_000);

  // R107-A: a row whose cover came from a file says so on that row; no batch line counts covers.
  // Fix round 1: the note is kept through a save and reload, and goes once a cover is chosen on that row.
  it("a restored row whose cover came from a file shows its own note, until a cover is chosen", async () => {
    const NOTE = "This post's cover was chosen from a file and isn't back. Choose it again.";
    store.set(
      KEY,
      JSON.stringify({
        savedAt: Date.now() - 60_000,
        someNotKept: false,
        legacyCoversLost: false,
        rows: [{ ...keptVideo({ kind: "default" }), coverFromFile: true }],
        batch: { deselected: [], youtubePrivacy: "public", googleMetadata: { postType: "update" }, timeOfDay: "18:00", everyDays: 1, firstDay: "", useSlots: false },
      }),
    );
    await mount();
    expect(text()).not.toContain("cover");
    await run(() => props(button("Restore")).onClick());
    expect(text()).toContain(NOTE);
    expect(text()).toContain("Your unsent post is back.");
    expect(text()).not.toContain(LEGACY_COVERS);

    // A save (an edit), then another reload: the note is still there.
    await run(() => props(findAll(container, (n) => n.nodeName === "TEXTAREA")[0]).onChange({ target: { value: "Edited" } }));
    await reload();
    await run(() => props(button("Restore")).onClick());
    expect(text()).toContain(NOTE);

    // A cover chosen on that row: the note goes, and stays gone after a save and a reload.
    await run(() => props(button("Change cover")).onClick());
    const frame = findAll(container, (n) => n.nodeName === "INPUT" && props(n)?.value === ("frame" as unknown))[0];
    await run(() => props(frame).onChange());
    expect(text()).not.toContain(NOTE);
    await reload();
    await run(() => props(button("Restore")).onClick());
    expect(text()).not.toContain(NOTE);
  }, 30_000);
});

