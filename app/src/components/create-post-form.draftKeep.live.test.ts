import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * 2026-12-01, on the mounted Create page: an unsent post is kept in this
 * browser (lib/createDraft.ts) and offered back when Create opens empty, so
 * Back, a crash or a closed tab no longer loses it.
 */

vi.mock("next/link", async () => {
  const { createElement: h } = await import("react");
  return { default: ({ href, children, ...rest }: { href: string; children: unknown }) => h("a", { href, ...rest }, children as never) };
});
const query = vi.hoisted(() => ({ search: "" }));
vi.mock("next/navigation", () => ({ useSearchParams: () => new URLSearchParams(query.search) }));
const conn = vi.hoisted(() => ({ platforms: ["x", "linkedin"] as string[] }));
vi.mock("@/hooks/useConnections", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/hooks/useConnections")>()),
  useConnections: () => ({
    connections: conn.platforms.map((platform) => ({ platform, connected: true })),
    loading: false,
    error: null,
    reload: () => {},
  }),
}));
/**
 * Set: a pick's preparation (HEIC to JPEG, shrinking) waits until it is released.
 * A .HEIC pick comes back as a JPEG under a new name, as the real one does.
 */
const prep = vi.hoisted(() => ({ hold: false, release: null as (() => void) | null }));
vi.mock("@/lib/prepareUploadFile", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/prepareUploadFile")>()),
  prepareUploadFile: (picked: File) => {
    const file = /\.heic$/i.test(picked.name)
      ? new File(["j"], picked.name.replace(/\.heic$/i, ".jpg"), { type: "image/jpeg" })
      : picked;
    return prep.hold ? new Promise<File>((resolve) => (prep.release = () => resolve(file))) : Promise.resolve(file);
  },
}));
vi.mock("@vercel/blob/client", () => ({
  upload: (key: string) => Promise.resolve({ url: `https://blob.example/${key}` }),
}));

import { makeDocument, type FakeNode } from "@/components/shell/fakeDom.testkit";
import { ToastProvider } from "@/components/ui/toast";
import { createDraftKey, type CreateDraft } from "@/lib/createDraft";
import { CreatePostForm } from "./create-post-form";

const KEY = createDraftKey("ws-1", "u-1");
const REUSED_PHOTO = {
  id: "item-1",
  storageLocation: "https://blob.example/media/ws-1/item-1.jpg",
  originalFilename: "beach.jpg",
  mimeType: "image/jpeg",
  sizeBytes: 1000,
  baseCaption: "",
  perPlatformOverrides: null,
  createdAt: "2026-11-01T00:00:00.000Z",
  lastUsedAt: null,
};

let root: Root;
let container: FakeNode;
let body: FakeNode;
let store: Map<string, string>;
let removals = 0;
let postStatus = 201;
/** Set: the next POST waits until it is called (a send in progress). */
let postRelease: (() => void) | null = null;
let postStalls = false;
const fetched: string[] = [];
const postBodies: Record<string, unknown>[] = [];

const fetchMock = vi.fn((input: unknown, init?: { method?: string; body?: unknown }) => {
  const url = String(input);
  fetched.push(url);
  if (url === "/api/posts" && init?.method === "POST") {
    postBodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
    const answer = () =>
      postStatus !== 201
        ? Response.json({ error: "Something went wrong." }, { status: postStatus })
        : Response.json({ postJob: { id: "job-1" } }, { status: 201 });
    if (postStalls) return new Promise<Response>((resolve) => (postRelease = () => resolve(answer())));
    if (postStatus !== 201) return Promise.resolve(answer());
    return Promise.resolve(Response.json({ postJob: { id: "job-1" } }, { status: 201 }));
  }
  if (url.startsWith("/api/media/item-gone")) return Promise.resolve(Response.json({ error: "That item was deleted." }, { status: 404 }));
  if (url.startsWith("/api/media/item-1")) return Promise.resolve(Response.json({ item: REUSED_PHOTO }));
  if (url.startsWith("/api/media/item-cap")) {
    return Promise.resolve(Response.json({ item: { ...REUSED_PHOTO, id: "item-cap", baseCaption: "Same post" } }));
  }
  return Promise.resolve(Response.json({}));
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
/** A plain prop's value (value, checked). */
function propValue(node: FakeNode, name: string): unknown {
  return (props(node) as Record<string, unknown>)[name];
}
function byId(id: string): FakeNode {
  const hit = find(container, (n) => n.attributes?.id === id);
  if (!hit) throw new Error(`no #${id}`);
  return hit;
}
async function settle() {
  for (let i = 0; i < 5; i += 1) {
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
/** Past the save's debounce. */
async function afterSaveWait() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 650));
  });
}
function findButton(text: string): FakeNode | null {
  return find(container, (n) => n.nodeName === "BUTTON" && (n.textContent as string).trim() === text);
}
function button(text: string): FakeNode {
  const hit = findButton(text);
  if (!hit) throw new Error(`no button ${text}`);
  return hit;
}
function dialogButton(text: string): FakeNode {
  const dialog = find(body, (n) => n.attributes?.role === "dialog");
  const hit = dialog && find(dialog, (n) => n.nodeName === "BUTTON" && (n.textContent as string).trim() === text);
  if (!hit) throw new Error(`no dialog button ${text}`);
  return hit;
}
function platformBox(label: string): FakeNode {
  const hit = find(
    container,
    (n) => n.nodeName === "LABEL" && (n.textContent as string).includes(label) && find(n, (c) => c.nodeName === "INPUT") !== null,
  );
  if (!hit) throw new Error(`no ${label} box`);
  return find(hit, (c) => c.nodeName === "INPUT") as FakeNode;
}
function tomorrowNoon(): string {
  const now = new Date(Date.now());
  const at = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 12, 0);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}T12:00`;
}

const pageSays = (text: string) => (body.textContent as string).includes(text);
const offerShown = () => pageSays("You have an unsent post from");
const captionValue = () => propValue(byId("post-caption"), "value") as string;
const typeCaption = (value: string) => run(() => props(byId("post-caption")).onChange({ target: { value } }));
const kept = () => (store.has(KEY) ? (JSON.parse(store.get(KEY) as string) as CreateDraft) : null);
function keep(draft: Partial<CreateDraft> & { platforms?: string[] }) {
  store.set(
    KEY,
    JSON.stringify({
      savedAt: Date.now(),
      caption: "Surf lesson today",
      overrides: null,
      ...(draft.platforms ? {} : { deselected: [] }),
      media: null,
      ...draft,
    }),
  );
}
/** Window listeners the page added (pagehide), so a test can fire one. */
let listeners: Map<string, Set<(event: unknown) => void>>;
function fire(type: string) {
  return act(async () => {
    for (const listener of listeners.get(type) ?? []) listener({ type });
  });
}
const pickPhoto = (name: string, type = "image/jpeg") =>
  run(() => props(byId("post-media")).onChange({ target: { files: [new File(["p"], name, { type })] } }));

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const made = makeDocument();
  container = made.container;
  body = made.doc.body as FakeNode;
  store = new Map();
  listeners = new Map();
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
    // R111-N: the live address names what the page reads (the hand-off is taken only then).
    location: {
      get href() {
        return `http://localhost/posts/new${query.search ? `?${query.search}` : ""}`;
      },
    },
    history: { state: null, replaceState() {} },
    confirm: () => false,
    setTimeout: (step: () => void, ms?: number) => setTimeout(step, ms),
    clearTimeout: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
    addEventListener(type: string, listener: (event: unknown) => void) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)?.add(listener);
    },
    removeEventListener(type: string, listener: (event: unknown) => void) {
      listeners.get(type)?.delete(listener);
    },
    localStorage: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, value),
      removeItem: (key: string) => {
        removals += 1;
        store.delete(key);
      },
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
  fetched.length = 0;
  postBodies.length = 0;
  postStatus = 201;
  postStalls = false;
  postRelease = null;
  removals = 0;
  prep.hold = false;
  prep.release = null;
  query.search = "";
  conn.platforms = ["x", "linkedin"];
  root = createRoot(container as unknown as HTMLElement);
});

async function mount() {
  await act(async () => {
    root.render(
      createElement(ToastProvider, null, createElement(CreatePostForm, { workspaceId: "ws-1", draftUserId: "u-1" })),
    );
  });
  await settle();
}

afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

describe("Create: the offer", () => {
  it("a kept draft and an empty form: the offer shows the time and the caption cut at 60 with …", async () => {
    const savedAt = Date.now();
    keep({ savedAt, caption: "b".repeat(70) });
    await mount();
    const time = new Date(savedAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    expect(pageSays(`You have an unsent post from ${time}: "${"b".repeat(60)}…"`)).toBe(true);
    expect(findButton("Restore")).not.toBeNull();
    expect(findButton("Discard")).not.toBeNull();
  });

  it("kept on an earlier day: the date", async () => {
    const savedAt = Date.now() - 3 * 24 * 3600 * 1000;
    keep({ savedAt });
    await mount();
    expect(pageSays(`You have an unsent post from ${new Date(savedAt).toLocaleDateString()}: "Surf lesson today"`)).toBe(true);
  });

  it("no draft kept: no offer", async () => {
    await mount();
    expect(offerShown()).toBe(false);
  });

  // R72 RA-2 changed these two on purpose: there was no offer, and the save
  // replaced the kept draft unseen within half a second.
  it("opened with ?mediaItemId=: the offer shows, and the kept draft is not replaced", async () => {
    keep({ caption: "Old post" });
    query.search = "mediaItemId=item-1";
    await mount();
    expect(offerShown()).toBe(true);
    await afterSaveWait();
    expect(kept()?.caption).toBe("Old post");
    expect(kept()?.media).toBeNull();
  });

  it("opened with ?shared=: the offer shows, and the kept draft is not replaced", async () => {
    keep({ caption: "Old post" });
    query.search = "shared=1";
    await mount();
    expect(offerShown()).toBe(true);
    await afterSaveWait();
    expect(kept()?.caption).toBe("Old post");
  });
});

describe("Create: opened with ?mediaItemId= and a kept caption (R72 RA-2)", () => {
  beforeEach(() => {
    keep({ caption: "Old post", deselected: ["linkedin"] });
    query.search = "mediaItemId=item-1";
  });

  it("Restore brings back the caption and the unticks, and keeps the item", async () => {
    await mount();
    await run(() => props(button("Restore")).onClick());
    expect(captionValue()).toBe("Old post");
    expect(pageSays("beach.jpg")).toBe(true);
    expect(propValue(platformBox("LinkedIn"), "checked")).toBe(false);
    expect(propValue(platformBox("X"), "checked")).toBe(true);
    await afterSaveWait();
    expect(kept()?.caption).toBe("Old post");
    expect(kept()?.media).toEqual({ kind: "library", id: "item-1" });
  });

  it("Discard removes the kept draft", async () => {
    await mount();
    await run(() => props(button("Discard")).onClick());
    expect(offerShown()).toBe(false);
    expect(kept()?.caption ?? "").not.toBe("Old post");
    await afterSaveWait();
    expect(kept()?.caption ?? "").not.toBe("Old post");
  });

  it("typing hides the offer and replaces the draft", async () => {
    await mount();
    await typeCaption("New post");
    expect(offerShown()).toBe(false);
    await afterSaveWait();
    expect(kept()?.caption).toBe("New post");
    expect(kept()?.media).toEqual({ kind: "library", id: "item-1" });
  });
});

describe("Create: Restore", () => {
  it("fills the caption, the per-platform captions and the person's unticks", async () => {
    conn.platforms = ["x", "linkedin", "facebook_page"];
    keep({ caption: "Main text", overrides: { x: "X only" }, deselected: ["linkedin", "instagram"] });
    await mount();
    await run(() => props(button("Restore")).onClick());
    expect(offerShown()).toBe(false);
    expect(captionValue()).toBe("Main text");
    expect(propValue(platformBox("X"), "checked")).toBe(true);
    expect(propValue(platformBox("LinkedIn"), "checked")).toBe(false);
    expect(find(container, (n) => n.nodeName === "TEXTAREA" && propValue(n, "value") === "X only")).not.toBeNull();
    // Still kept until it is sent or discarded.
    await afterSaveWait();
    expect(kept()?.caption).toBe("Main text");
  });

  it("a Media library item comes back through the reuse path", async () => {
    keep({ caption: "With a photo", media: { kind: "library", id: "item-1" } });
    await mount();
    await run(() => props(button("Restore")).onClick());
    expect(fetched.some((url) => url.startsWith("/api/media/item-1"))).toBe(true);
    expect(pageSays("beach.jpg")).toBe(true);
    expect(captionValue()).toBe("With a photo");
  });

  it("a picked file: asks for it again, and nothing is downloaded or uploaded", async () => {
    keep({ caption: "With a video", media: { kind: "file", name: "lesson.mp4", type: "video/mp4" } });
    await mount();
    const before = fetched.length;
    await run(() => props(button("Restore")).onClick());
    expect(pageSays("Your caption is back. Choose lesson.mp4 again to attach it.")).toBe(true);
    expect(fetched.slice(before).some((url) => url.includes("blob") || url.includes("upload"))).toBe(false);
    expect(captionValue()).toBe("With a video");
    await afterSaveWait();
    expect(kept()?.media).toEqual({ kind: "file", name: "lesson.mp4", type: "video/mp4" });
  });
});

describe("Create: Discard", () => {
  it("removes the draft and the offer", async () => {
    keep({});
    await mount();
    await run(() => props(button("Discard")).onClick());
    expect(offerShown()).toBe(false);
    expect(store.has(KEY)).toBe(false);
  });
});

describe("Create: new work", () => {
  it("typing without restoring hides the offer and replaces the draft", async () => {
    keep({ caption: "Old post" });
    await mount();
    await typeCaption("New post");
    expect(offerShown()).toBe(false);
    await afterSaveWait();
    expect(kept()?.caption).toBe("New post");
    expect(kept()?.deselected).toEqual([]);
  });

  it("nothing typed: nothing kept", async () => {
    await mount();
    await afterSaveWait();
    expect(store.has(KEY)).toBe(false);
  });
});

describe("Create: after a send", () => {
  async function written() {
    await mount();
    await typeCaption("Surf lesson today");
    await afterSaveWait();
    expect(kept()?.caption).toBe("Surf lesson today");
  }

  it("Publish now succeeds: the draft is cleared", async () => {
    await written();
    await run(() => props(byId("create-post-form")).onSubmit({ preventDefault() {} }));
    await run(() => props(dialogButton("Publish without a photo")).onClick());
    expect(postBodies).toHaveLength(1);
    await afterSaveWait();
    expect(store.has(KEY)).toBe(false);
  }, 15_000);

  it("Schedule succeeds: the draft is cleared", async () => {
    await written();
    await run(() => props(button("Schedule")).onClick());
    await run(() => props(byId("post-schedule")).onChange({ target: { value: tomorrowNoon() } }));
    await run(() => props(byId("create-post-form")).onSubmit({ preventDefault() {} }));
    await run(() => props(dialogButton("Schedule without a photo")).onClick());
    expect(postBodies).toHaveLength(1);
    await afterSaveWait();
    expect(store.has(KEY)).toBe(false);
  }, 15_000);

  it("Save draft succeeds: the draft is cleared", async () => {
    await written();
    await run(() => props(button("Save draft")).onClick());
    await run(() => props(byId("create-post-form")).onSubmit({ preventDefault() {} }));
    expect(postBodies).toHaveLength(1);
    await afterSaveWait();
    expect(store.has(KEY)).toBe(false);
  }, 15_000);

  it("a failed send keeps it", async () => {
    postStatus = 500;
    await written();
    await run(() => props(button("Save draft")).onClick());
    await run(() => props(byId("create-post-form")).onSubmit({ preventDefault() {} }));
    expect(postBodies).toHaveLength(1);
    await afterSaveWait();
    expect(kept()?.caption).toBe("Surf lesson today");
  }, 15_000);
});

// Review fix: work that goes from something to nothing in this visit takes the
// kept draft with it, so deleted text is never offered back.
describe("Create: the kept work emptied", () => {
  it("typed, then everything cleared: the draft is removed after the wait", async () => {
    await mount();
    await typeCaption("Surf lesson today");
    await afterSaveWait();
    expect(kept()?.caption).toBe("Surf lesson today");
    await typeCaption("");
    expect(store.has(KEY)).toBe(true);
    await afterSaveWait();
    expect(store.has(KEY)).toBe(false);
  });

  it("restored, then cleared: removed", async () => {
    keep({ caption: "Old post" });
    await mount();
    await run(() => props(button("Restore")).onClick());
    await typeCaption("");
    await afterSaveWait();
    expect(store.has(KEY)).toBe(false);
  });

  it("opened empty with a kept draft and nothing touched: kept, and offered", async () => {
    keep({ caption: "Old post" });
    await mount();
    await afterSaveWait();
    expect(kept()?.caption).toBe("Old post");
    expect(offerShown()).toBe(true);
  });

  it("while a send is under way the work reads as none, and a failed send: kept", async () => {
    await mount();
    await typeCaption("Surf lesson today");
    await afterSaveWait();
    postStatus = 500;
    postStalls = true;
    await run(() => props(button("Save draft")).onClick());
    await run(() => props(byId("create-post-form")).onSubmit({ preventDefault() {} }));
    expect(postBodies).toHaveLength(1);
    await afterSaveWait();
    expect(kept()?.caption).toBe("Surf lesson today");
    await run(() => postRelease?.());
    await afterSaveWait();
    expect(kept()?.caption).toBe("Surf lesson today");
  }, 15_000);

  it("a restored Media item that no longer loads, with no caption: removed", async () => {
    keep({ caption: "", media: { kind: "library", id: "item-gone" } });
    await mount();
    await run(() => props(button("Restore")).onClick());
    expect(fetched.some((url) => url.startsWith("/api/media/item-gone"))).toBe(true);
    await afterSaveWait();
    expect(store.has(KEY)).toBe(false);
  });
});

// Second review of the emptied-work fix.
describe("Create: a pick being prepared, retyping, and one clear per send", () => {
  const wait = (ms: number) =>
    act(async () => {
      await new Promise((resolve) => setTimeout(resolve, ms));
    });

  it("no caption, a file attached, then a pick prepared for over 500 ms: kept throughout, then saved with the new file", async () => {
    await mount();
    await pickPhoto("first.jpg");
    await afterSaveWait();
    expect(kept()?.media).toEqual({ kind: "file", name: "first.jpg", type: "image/jpeg" });
    prep.hold = true;
    await pickPhoto("second.jpg");
    await afterSaveWait();
    expect(store.has(KEY)).toBe(true);
    expect(kept()?.media).toEqual({ kind: "file", name: "second.jpg", type: "image/jpeg" });
    await run(() => prep.release?.());
    await afterSaveWait();
    expect(kept()?.media).toEqual({ kind: "file", name: "second.jpg", type: "image/jpeg" });
  }, 15_000);

  it("typed, cleared and typed again within the wait: the new text is kept", async () => {
    await mount();
    await typeCaption("First");
    await typeCaption("");
    await typeCaption("Second");
    await afterSaveWait();
    expect(kept()?.caption).toBe("Second");
  });

  it("a successful send removes it once; a draft another tab writes 200 ms later survives", async () => {
    await mount();
    await typeCaption("Surf lesson today");
    await afterSaveWait();
    await run(() => props(button("Save draft")).onClick());
    await run(() => props(byId("create-post-form")).onSubmit({ preventDefault() {} }));
    expect(postBodies).toHaveLength(1);
    expect(store.has(KEY)).toBe(false);
    await wait(200);
    keep({ caption: "From another tab" });
    await afterSaveWait();
    expect(kept()?.caption).toBe("From another tab");
    expect(removals).toBe(1);
  }, 15_000);
});

// R72 RA-1: Restore re-applies the person's own unticks, not a list of the
// ticked platforms (which left out the ones greyed on a text-only page).
describe("Create: Restore and the platforms", () => {
  beforeEach(() => {
    conn.platforms = ["x", "linkedin", "instagram"];
  });

  it("a text-only draft with X unticked: Restore, add a photo: Instagram ticked, X not", async () => {
    keep({ caption: "Surf lesson today", deselected: ["x"] });
    await mount();
    await run(() => props(button("Restore")).onClick());
    await pickPhoto("beach.jpg");
    expect(propValue(platformBox("Instagram"), "checked")).toBe(true);
    expect(propValue(platformBox("X"), "checked")).toBe(false);
    expect(propValue(platformBox("LinkedIn"), "checked")).toBe(true);
  });

  it("a draft with nothing unticked: everything ticked once a photo is added", async () => {
    keep({ caption: "Surf lesson today", deselected: [] });
    await mount();
    await run(() => props(button("Restore")).onClick());
    await pickPhoto("beach.jpg");
    for (const label of ["X", "LinkedIn", "Instagram"]) expect(propValue(platformBox(label), "checked")).toBe(true);
  });

  it("an untick of a platform no longer connected is dropped", async () => {
    keep({ caption: "Surf lesson today", deselected: ["facebook_page", "x"] });
    await mount();
    await run(() => props(button("Restore")).onClick());
    await afterSaveWait();
    expect(kept()?.deselected).toEqual(["x"]);
  });

  it("an old v1 draft (the ticked list): restores with nothing unticked", async () => {
    keep({ caption: "Surf lesson today", platforms: ["x"] });
    await mount();
    await run(() => props(button("Restore")).onClick());
    expect(captionValue()).toBe("Surf lesson today");
    await pickPhoto("beach.jpg");
    for (const label of ["X", "LinkedIn", "Instagram"]) expect(propValue(platformBox(label), "checked")).toBe(true);
  });
});

// R72 RA-3.
describe("Create: the line asking for the file again", () => {
  it("no caption kept: only how to attach it", async () => {
    keep({ caption: "", media: { kind: "file", name: "lesson.mp4", type: "video/mp4" } });
    await mount();
    await run(() => props(button("Restore")).onClick());
    expect(pageSays("Choose lesson.mp4 again to attach it.")).toBe(true);
    expect(pageSays("Your caption is back")).toBe(false);
  });

  it("a HEIC pick is kept by the name the person picked, not the converted JPEG's", async () => {
    await mount();
    await pickPhoto("IMG_0001.HEIC", "image/heic");
    await afterSaveWait();
    expect(kept()?.media).toMatchObject({ kind: "file", name: "IMG_0001.HEIC" });
  });

  // R73-C B7: the line can be dismissed; the kept draft still names the file.
  it("Dismiss hides the line, and the kept draft still asks for the file next time", async () => {
    keep({ caption: "With a video", media: { kind: "file", name: "lesson.mp4", type: "video/mp4" } });
    await mount();
    await run(() => props(button("Restore")).onClick());
    expect(pageSays("Choose lesson.mp4 again to attach it.")).toBe(true);
    await run(() => props(button("Dismiss")).onClick({ currentTarget: null }));
    expect(pageSays("Choose lesson.mp4 again to attach it.")).toBe(false);
    expect(captionValue()).toBe("With a video");
    await afterSaveWait();
    expect(kept()?.media).toEqual({ kind: "file", name: "lesson.mp4", type: "video/mp4" });
  });

  // R73-C B6: R72 RA-3b kept the picked name for a single pick only.
  it("a several-photo HEIC pick is kept by the first photo's picked name", async () => {
    await mount();
    const heic = (name: string) => new File(["p"], name, { type: "image/heic" });
    await run(() => props(byId("post-media")).onChange({ target: { files: [heic("IMG_0001.HEIC"), heic("IMG_0002.HEIC")] } }));
    await afterSaveWait();
    expect(kept()?.media).toMatchObject({ kind: "file", name: "IMG_0001.HEIC" });
  });
});

// R72 RA-4.
describe("Create: the sweep when it opens", () => {
  it("removes an 8-day-old draft of another workspace and keeps a fresh one", async () => {
    const old = createDraftKey("ws-2", "u-1");
    const fresh = createDraftKey("ws-3", "u-1");
    const draft = { caption: "Hi", overrides: null, deselected: [], media: null };
    store.set(old, JSON.stringify({ ...draft, savedAt: Date.now() - 8 * 24 * 3600 * 1000 }));
    store.set(fresh, JSON.stringify({ ...draft, savedAt: Date.now() - 3600 * 1000 }));
    store.set(createDraftKey("ws-4", "u-1"), "not json");
    await mount();
    expect(store.has(old)).toBe(false);
    expect(store.has(createDraftKey("ws-4", "u-1"))).toBe(false);
    expect(store.has(fresh)).toBe(true);
  });

  it("storage that throws: the page still opens and takes typing", async () => {
    Object.assign(window as object, {
      localStorage: {
        getItem: () => {
          throw new Error("denied");
        },
        setItem: () => {
          throw new Error("denied");
        },
        removeItem: () => {
          throw new Error("denied");
        },
        get length(): number {
          throw new Error("denied");
        },
        key: () => {
          throw new Error("denied");
        },
      },
    });
    await mount();
    await typeCaption("Still works");
    await afterSaveWait();
    expect(captionValue()).toBe("Still works");
  });
});

// R72 RA-5: the last half second of typing used to be dropped.
describe("Create: the page going away within the wait", () => {
  it("typed, then unmounted within 500 ms: the draft holds the full text", async () => {
    await mount();
    await typeCaption("Surf lesson");
    await afterSaveWait();
    await typeCaption("Surf lesson today at 9");
    await act(async () => root.unmount());
    expect(kept()?.caption).toBe("Surf lesson today at 9");
  });

  it("typed, then pagehide within 500 ms: the same", async () => {
    await mount();
    await typeCaption("Surf lesson today at 9");
    expect(store.has(KEY)).toBe(false);
    await fire("pagehide");
    expect(kept()?.caption).toBe("Surf lesson today at 9");
  });

  it("after a successful send: nothing is saved again on pagehide or unmount", async () => {
    await mount();
    await typeCaption("Surf lesson today");
    await run(() => props(button("Save draft")).onClick());
    await run(() => props(byId("create-post-form")).onSubmit({ preventDefault() {} }));
    expect(postBodies).toHaveLength(1);
    await fire("pagehide");
    await act(async () => root.unmount());
    expect(store.has(KEY)).toBe(false);
  }, 15_000);
});

// R72 RA-6: a platform's own caption outlives being greyed out.
describe("Create: per-platform captions of a file draft", () => {
  it("Restore without choosing the photo: the Instagram caption stays kept, and shows once the photo is chosen", async () => {
    conn.platforms = ["x", "instagram"];
    keep({ caption: "Main text", overrides: { instagram: "IG only" }, media: { kind: "file", name: "beach.jpg", type: "image/jpeg" } });
    await mount();
    await run(() => props(button("Restore")).onClick());
    await afterSaveWait();
    expect(kept()?.overrides).toEqual({ instagram: "IG only" });
    await pickPhoto("beach.jpg");
    expect(find(container, (n) => n.nodeName === "TEXTAREA" && propValue(n, "value") === "IG only")).not.toBeNull();
  });
});

// R72 RA-7: a send in one tab must not take the draft another tab kept since.
describe("Create: two tabs", () => {
  it("this tab writes, another writes newer, this tab sends: the other's draft survives", async () => {
    await mount();
    await typeCaption("From this tab");
    await afterSaveWait();
    expect(kept()?.caption).toBe("From this tab");
    keep({ caption: "From another tab", savedAt: (kept()?.savedAt ?? 0) + 1000 });
    await run(() => props(button("Save draft")).onClick());
    await run(() => props(byId("create-post-form")).onSubmit({ preventDefault() {} }));
    expect(postBodies).toHaveLength(1);
    await afterSaveWait();
    expect(kept()?.caption).toBe("From another tab");
  }, 15_000);
});

// R73-C B5 (found live 2 Dec): the offer left unanswered, the same post made
// again from Media and sent: the kept copy of it goes, offer and all. A
// different kept post stays.
describe("Create: the same post sent while its kept copy is offered", () => {
  async function sendSaved() {
    await run(() => props(button("Save draft")).onClick());
    await run(() => props(byId("create-post-form")).onSubmit({ preventDefault() {} }));
    expect(postBodies).toHaveLength(1);
    await afterSaveWait();
  }

  it("the same caption and Media item: the kept draft and the offer go", async () => {
    keep({ caption: "Same post", media: { kind: "library", id: "item-cap" }, savedAt: Date.now() - 60_000 });
    query.search = "mediaItemId=item-cap";
    await mount();
    expect(offerShown()).toBe(true);
    expect(captionValue()).toBe("Same post");
    await sendSaved();
    expect(store.has(KEY)).toBe(false);
    expect(offerShown()).toBe(false);
  }, 15_000);

  it("a different kept caption: kept, and still offered", async () => {
    keep({ caption: "Another post", media: { kind: "library", id: "item-cap" } });
    query.search = "mediaItemId=item-cap";
    await mount();
    await sendSaved();
    expect(kept()?.caption).toBe("Another post");
    expect(offerShown()).toBe(true);
  }, 15_000);

  // R113: once the post from the address is sent, the form no longer holds
  // anything the address brought, so Restore brings back the kept post's own
  // Media item instead of assuming the address's item is still attached.
  it("Restore after sending the address's post brings back the kept post's own Media item", async () => {
    // As Next's router does with a null state: the page reads the cleaned address.
    Object.assign(window as object, {
      history: {
        state: null,
        replaceState: (_state: unknown, _title: string, next: string) => {
          query.search = new URL(next, "http://localhost").search.replace(/^\?/, "");
        },
      },
    });
    keep({ caption: "Another post", media: { kind: "library", id: "item-other" } });
    query.search = "mediaItemId=item-cap";
    await mount();
    expect(query.search).toBe("");
    await sendSaved();
    expect(offerShown()).toBe(true);
    const before = fetched.length;
    await run(() => props(button("Restore")).onClick());
    expect(fetched.slice(before).some((url) => url.startsWith("/api/media/item-other"))).toBe(true);
    expect(captionValue()).toBe("Another post");
  }, 15_000);

  it("a failed send: kept, and still offered", async () => {
    postStatus = 500;
    keep({ caption: "Same post", media: { kind: "library", id: "item-cap" } });
    query.search = "mediaItemId=item-cap";
    await mount();
    await sendSaved();
    expect(kept()?.caption).toBe("Same post");
    expect(offerShown()).toBe(true);
  }, 15_000);
});

// R112-N: Create drops ?shared= once the shared file is taken, and the router
// then reads the address without it. The file is still the address's doing, so
// the kept post stays offered and is not saved over until the person chooses.
describe("Create: a shared file arriving after ?shared= left the address (R112-N)", () => {
  let replaced: string[];
  beforeEach(() => {
    replaced = [];
    Object.assign(window as object, {
      history: {
        state: null,
        // As Next's router does with a null state: the page reads the new address.
        replaceState: (_state: unknown, _title: string, next: string) => {
          replaced.push(next);
          query.search = new URL(next, "http://localhost").search.replace(/^\?/, "");
        },
      },
    });
    const entries = new Map<string, Response>([
      [
        "/shared-file",
        new Response("photo", {
          headers: { "Content-Type": "image/jpeg", "X-File-Name": "wave.jpg", "X-Shared-At": String(Date.now() - 1000) },
        }),
      ],
    ]);
    vi.stubGlobal("caches", {
      open: async () => ({
        match: async (key: string) => entries.get(key),
        delete: async (key: string) => entries.delete(key),
      }),
    });
  });

  it("the file arrives and ?shared= is dropped: the offer still shows and the kept post is not replaced", async () => {
    keep({ caption: "Old post" });
    query.search = "shared=1";
    await mount();
    expect(replaced).toEqual(["/posts/new"]);
    expect(query.search).toBe("");
    expect(pageSays("wave.jpg")).toBe(true);
    expect(offerShown()).toBe(true);
    await afterSaveWait();
    expect(kept()?.caption).toBe("Old post");
    expect(kept()?.media).toBeNull();
    expect(offerShown()).toBe(true);
  });

  it("Restore then brings back the kept text and keeps the shared file", async () => {
    keep({ caption: "Old post" });
    query.search = "shared=1";
    await mount();
    await run(() => props(button("Restore")).onClick());
    expect(captionValue()).toBe("Old post");
    expect(pageSays("wave.jpg")).toBe(true);
  });
});
