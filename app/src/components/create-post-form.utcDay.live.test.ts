import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * R82-T round 2: a post refused by a daily limit (a UTC day) says what that
 * day covers in this browser's time, from the time sent; a refusal with any
 * other code is the route's sentence alone.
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
import { CreatePostForm } from "./create-post-form";

let root: Root;
let container: FakeNode;
let body: FakeNode;
let winListeners: Map<string, unknown>;
let docListeners: Map<string, unknown>;
const postBodies: Record<string, unknown>[] = [];
const LIMIT = "That day (UTC) already has 15 posts, which is this workspace's daily limit. Pick another day.";
let refusalCode = "";

const fetchMock = vi.fn((input: unknown, init?: { method?: string; body?: unknown }) => {
  const url = String(input);
  if (url.startsWith("/api/tiktok/creator-info")) {
    return Promise.resolve(
      Response.json({ creatorNickname: "Test creator", privacyLevelOptions: ["SELF_ONLY"], maxVideoPostDurationSec: 60 }),
    );
  }
  if (url === "/api/posts" && init?.method === "POST") {
    postBodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
    return Promise.resolve(Response.json({ error: LIMIT, code: refusalCode }, { status: 429 }));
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

describe("Create: a scheduled post refused by the daily limit", () => {
  async function scheduleOne() {
    conn.platforms = ["youtube"];
    await mount();
    await typeCaption("Surf lesson today");
    await pickVideo();
    await run(() => props(button("Schedule")).onClick());
    await run(() => props(byId("post-schedule")).onChange({ target: { value: tomorrowNoon() } }));
    await run(() => props(byId("create-post-form")).onSubmit({ preventDefault() {} }));
    expect(postBodies).toHaveLength(1);
  }

  it("the limit code: the route's sentence, then the UTC day in local time", async () => {
    refusalCode = "WORKSPACE_DAILY_POST_LIMIT";
    await scheduleOne();
    expect(pageSays(LIMIT)).toBe(true);
    expect(pageSays("That UTC day, ")).toBe(true);
    expect(pageSays(" your time.")).toBe(true);
  }, 15_000);

  it("another code: the route's sentence alone", async () => {
    refusalCode = "SOMETHING_ELSE";
    await scheduleOne();
    expect(pageSays(LIMIT)).toBe(true);
    expect(pageSays("That UTC day")).toBe(false);
  }, 15_000);
});
