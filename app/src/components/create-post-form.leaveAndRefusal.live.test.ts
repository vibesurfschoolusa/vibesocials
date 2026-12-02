import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * 2026-11-30, on the mounted Create page:
 * - unsent work (a caption, a file) puts up the leave guard, and a sent post
 *   takes it down;
 * - with TikTok ticked and the workspace's last TikTok post refused because the
 *   account is public, a plain line says so near "Publish to". It blocks nothing.
 */

vi.mock("next/link", async () => {
  const { createElement: h } = await import("react");
  return { default: ({ href, children, ...rest }: { href: string; children: unknown }) => h("a", { href, ...rest }, children as never) };
});
vi.mock("next/navigation", () => ({ useSearchParams: () => new URLSearchParams() }));
const conn = vi.hoisted(() => ({ platforms: ["x"] as string[] }));
vi.mock("@/hooks/useConnections", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/hooks/useConnections")>()),
  useConnections: () => ({
    connections: conn.platforms.map((platform) => ({ platform, connected: true })),
    loading: false,
    error: null,
    reload: () => {},
  }),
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
import { TIKTOK_LAST_POST_PUBLIC_ACCOUNT_TEXT } from "@/lib/tiktokPostRules";
import { CreatePostForm } from "./create-post-form";

let root: Root;
let container: FakeNode;
let body: FakeNode;
let winListeners: Map<string, unknown>;
let docListeners: Map<string, unknown>;
const postBodies: Record<string, unknown>[] = [];

const fetchMock = vi.fn((input: unknown, init?: { method?: string; body?: unknown }) => {
  const url = String(input);
  if (url.startsWith("/api/tiktok/creator-info")) {
    return Promise.resolve(
      Response.json({ creatorNickname: "Test creator", privacyLevelOptions: ["SELF_ONLY"], maxVideoPostDurationSec: 60 }),
    );
  }
  if (url === "/api/posts" && init?.method === "POST") {
    postBodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
    return Promise.resolve(Response.json({ postJob: { id: "job-1" } }, { status: 201 }));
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
function button(text: string): FakeNode {
  const hit = find(container, (n) => n.nodeName === "BUTTON" && (n.textContent as string).trim() === text);
  if (!hit) throw new Error(`no button ${text}`);
  return hit;
}
function dialogButton(text: string): FakeNode {
  const dialog = find(body, (n) => n.attributes?.role === "dialog");
  const hit = dialog && find(dialog, (n) => n.nodeName === "BUTTON" && (n.textContent as string).trim() === text);
  if (!hit) throw new Error(`no dialog button ${text}`);
  return hit;
}
/** The "Publish to" checkbox of a platform, found by its label. */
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
const typeCaption = (value: string) => run(() => props(byId("post-caption")).onChange({ target: { value } }));
const pickVideo = () =>
  run(() => props(byId("post-media")).onChange({ target: { files: [new File(["v"], "lesson.mp4", { type: "video/mp4" })] } }));
const guardUp = () => winListeners.has("beforeunload") && docListeners.has("click");

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const made = makeDocument();
  container = made.container;
  body = made.doc.body as FakeNode;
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
    location: { href: "http://localhost/posts/new" },
    confirm: () => false,
    setTimeout: (step: () => void, ms?: number) => setTimeout(step, ms),
    clearTimeout: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
    addEventListener: (type: string, fn: unknown) => winListeners.set(type, fn),
    removeEventListener: (type: string, fn: unknown) => {
      if (winListeners.get(type) === fn) winListeners.delete(type);
    },
  });
  const createNode = made.doc.createElement as (tag: string) => FakeNode;
  Object.assign(made.doc, {
    addEventListener: (type: string, fn: unknown) => docListeners.set(type, fn),
    removeEventListener: (type: string, fn: unknown) => {
      if (docListeners.get(type) === fn) docListeners.delete(type);
    },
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
  postBodies.length = 0;
  conn.platforms = ["x"];
  root = createRoot(container as unknown as HTMLElement);
});

async function mount(extra: Record<string, unknown> = {}) {
  await act(async () => {
    root.render(createElement(ToastProvider, null, createElement(CreatePostForm, { workspaceId: "ws-1", ...extra })));
  });
  await settle();
}

afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

describe("Create: the leave guard", () => {
  it("empty page: no guard", async () => {
    await mount();
    expect(guardUp()).toBe(false);
  });

  it("a caption typed: the guard is up; a scheduled post sent: it is down", async () => {
    await mount();
    await typeCaption("Surf lesson today");
    expect(guardUp()).toBe(true);
    await typeCaption("");
    expect(guardUp()).toBe(false);
    conn.platforms = ["youtube"];
    await mount();
    await typeCaption("Surf lesson today");
    await pickVideo();
    expect(guardUp()).toBe(true);
    await run(() => props(button("Schedule")).onClick());
    await run(() => props(byId("post-schedule")).onChange({ target: { value: tomorrowNoon() } }));
    await run(() => props(byId("create-post-form")).onSubmit({ preventDefault() {} }));
    expect(postBodies).toHaveLength(1);
    expect(guardUp()).toBe(false);
  }, 15_000);

  it("a file picked: the guard is up", async () => {
    conn.platforms = ["youtube"];
    await mount();
    await pickVideo();
    expect(guardUp()).toBe(true);
  });

  it("while a send runs: a close or reload still asks, an in-app link doesn't (R72 RB1)", async () => {
    conn.platforms = ["youtube"];
    let finishPost: (response: Response) => void = () => {};
    const original = fetchMock.getMockImplementation();
    fetchMock.mockImplementation((input: unknown, init?: { method?: string; body?: unknown }) => {
      const url = String(input);
      if (url === "/api/posts" && init?.method === "POST") {
        return new Promise<Response>((resolve) => {
          finishPost = resolve;
        });
      }
      return Promise.resolve(Response.json({}));
    });
    try {
      await mount();
      await typeCaption("Surf lesson today");
      await pickVideo();
      await run(() => props(button("Schedule")).onClick());
      await run(() => props(byId("post-schedule")).onChange({ target: { value: tomorrowNoon() } }));
      await run(() => props(byId("create-post-form")).onSubmit({ preventDefault() {} }));
      expect(winListeners.has("beforeunload")).toBe(true);
      expect(docListeners.has("click")).toBe(false);
      await run(() => finishPost(Response.json({ postJob: { id: "job-2" } }, { status: 201 })));
      expect(winListeners.has("beforeunload")).toBe(false);
    } finally {
      if (original) fetchMock.mockImplementation(original);
    }
  }, 15_000);

  it("unmounting takes it down", async () => {
    await mount();
    await typeCaption("Surf lesson today");
    await act(async () => root.unmount());
    expect(guardUp()).toBe(false);
    root = createRoot(container as unknown as HTMLElement);
  });
});

describe("Create: TikTok refused the last post for a public account", () => {
  async function tiktokVideo(flag: boolean) {
    conn.platforms = ["youtube", "tiktok"];
    await mount({ lastPublicPostRefused: flag });
    await typeCaption("Surf lesson today");
    await pickVideo();
  }

  it("TikTok ticked and the flag on: the line shows", async () => {
    await tiktokVideo(true);
    expect(pageSays(TIKTOK_LAST_POST_PUBLIC_ACCOUNT_TEXT)).toBe(true);
  });

  it("TikTok unticked: the line goes", async () => {
    await tiktokVideo(true);
    await run(() => props(platformBox("TikTok")).onChange({ target: { checked: false } }));
    expect(pageSays(TIKTOK_LAST_POST_PUBLIC_ACCOUNT_TEXT)).toBe(false);
  });

  it("the flag off: no line", async () => {
    await tiktokVideo(false);
    expect(pageSays(TIKTOK_LAST_POST_PUBLIC_ACCOUNT_TEXT)).toBe(false);
  });

  it("publishing is not blocked by it", async () => {
    await tiktokVideo(true);
    await run(() => props(byId("tiktok-privacy")).onChange({ target: { value: "SELF_ONLY" } }));
    const preview = find(container, (node) => node.nodeName === "VIDEO" && "onLoadedMetadata" in props(node));
    if (!preview) throw new Error("No video preview");
    await run(() => props(preview).onLoadedMetadata({ currentTarget: { duration: 12 } }));
    await run(() => props(byId("create-post-form")).onSubmit({ preventDefault() {} }));
    await run(() => props(dialogButton("Publish now")).onClick());
    expect(postBodies).toHaveLength(1);
    expect(postBodies[0].platforms).toEqual(expect.arrayContaining(["tiktok"]));
  }, 15_000);
});
