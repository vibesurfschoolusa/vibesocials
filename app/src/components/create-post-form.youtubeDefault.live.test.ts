import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * 2026-11-30: YouTube's privacy on Create starts on the workspace's
 * "YouTube visibility for new posts" (Public when never set), and a sent post
 * puts it back to that value, not to "unlisted".
 */

vi.mock("next/link", async () => {
  const { createElement: h } = await import("react");
  return { default: ({ href, children, ...rest }: { href: string; children: unknown }) => h("a", { href, ...rest }, children as never) };
});
vi.mock("next/navigation", () => ({ useSearchParams: () => new URLSearchParams() }));
vi.mock("@/hooks/useConnections", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/hooks/useConnections")>()),
  useConnections: () => ({
    connections: [{ platform: "youtube", connected: true }],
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
const postBodies: Record<string, unknown>[] = [];

const fetchMock = vi.fn((input: unknown, init?: { method?: string; body?: unknown }) => {
  const url = String(input);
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

function tomorrowNoon(): string {
  const now = new Date(Date.now());
  const at = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 12, 0);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}T12:00`;
}

const pickVideo = () =>
  run(() => props(byId("post-media")).onChange({ target: { files: [new File(["x"], "clip.mp4", { type: "video/mp4" })] } }));
const privacy = () => String(props(byId("youtube-privacy")).value);
const choosePrivacy = (value: string) => run(() => props(byId("youtube-privacy")).onChange({ target: { value } }));

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const made = makeDocument();
  container = made.container;
  body = made.doc.body as FakeNode;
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
    setTimeout: (step: () => void, ms?: number) => setTimeout(step, ms),
    clearTimeout: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
  });
  const createNode = made.doc.createElement as (tag: string) => FakeNode;
  Object.assign(made.doc, {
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

describe("Create: YouTube privacy starts on the workspace's choice (2026-11-30)", () => {
  it("starts on Public when the workspace never chose", async () => {
    await mount();
    await pickVideo();
    expect(privacy()).toBe("public");
  });

  it.each(["public", "unlisted", "private"])("starts on %s when the workspace chose it", async (value) => {
    await mount({ youtubePrivacyDefault: value });
    await pickVideo();
    expect(privacy()).toBe(value);
  });

  it("after a sent post, goes back to the workspace's choice, not to what the last post used", async () => {
    await mount({ youtubePrivacyDefault: "private" });
    await run(() => props(byId("post-caption")).onChange({ target: { value: "Surf lesson today" } }));
    await pickVideo();
    await choosePrivacy("public");
    await run(() => props(button("Schedule")).onClick());
    await run(() => props(byId("post-schedule")).onChange({ target: { value: tomorrowNoon() } }));
    await run(() => props(byId("create-post-form")).onSubmit({ preventDefault() {} }));

    expect(postBodies).toHaveLength(1);
    expect(postBodies[0].youtubeMetadata).toEqual({ privacyStatus: "public", madeForKids: false });
    expect(String(body.textContent)).not.toContain("Unexpected error");
    await pickVideo();
    expect(privacy()).toBe("private");
  }, 15_000);
});

// R85: the made-for-kids choice reaches the request; No unless chosen.
describe("Create: made for kids", () => {
  it("sends Yes when chosen, and is back to No after the post is sent", async () => {
    await mount();
    await run(() => props(byId("post-caption")).onChange({ target: { value: "Kids surf camp" } }));
    await pickVideo();
    expect(String(props(byId("youtube-made-for-kids")).value)).toBe("no");
    await run(() => props(byId("youtube-made-for-kids")).onChange({ target: { value: "yes" } }));
    await run(() => props(button("Schedule")).onClick());
    await run(() => props(byId("post-schedule")).onChange({ target: { value: tomorrowNoon() } }));
    await run(() => props(byId("create-post-form")).onSubmit({ preventDefault() {} }));

    expect(postBodies).toHaveLength(1);
    expect(postBodies[0].youtubeMetadata).toEqual({ privacyStatus: "public", madeForKids: true });
    await pickVideo();
    expect(String(props(byId("youtube-made-for-kids")).value)).toBe("no");
  }, 15_000);
});
