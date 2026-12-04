import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * 2026-11-30: Add many's "YouTube privacy" starts on the workspace's
 * "YouTube visibility for new posts", and on Public when it was never set.
 */

vi.mock("next/link", async () => {
  const { createElement: h } = await import("react");
  return { default: ({ href, children, ...rest }: { href: string; children: unknown }) => h("a", { href, ...rest }, children as never) };
});
vi.mock("next/navigation", () => ({ useSearchParams: () => new URLSearchParams(), useRouter: () => ({ push() {}, refresh() {} }) }));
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
import { BULK_YOUTUBE_KIDS_NOTE } from "@/components/youtube-post-settings";
import { YOUTUBE_PRIVACY_HELP } from "@/lib/youtubePrivacy";
import { BulkPostsForm } from "./bulk-posts-form";

let root: Root;
let container: FakeNode;

const fetchMock = vi.fn(() => Promise.resolve(Response.json({})));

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

async function mountWithAVideo(extra: Record<string, unknown> = {}) {
  await act(async () => {
    root.render(createElement(ToastProvider, null, createElement(BulkPostsForm, { workspaceId: "ws-1", ...extra })));
  });
  await settle();
  await run(() => props(byId("bulk-ai-captions")).onChange({ target: { checked: false } }));
  await run(() =>
    props(byId("bulk-files")).onChange({ target: { files: [new File(["v"], "clip.mp4", { type: "video/mp4" })] } }),
  );
}
const privacy = () => String(props(byId("bulk-youtube-privacy")).value);

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const made = makeDocument();
  container = made.container;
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
  });
  // The privacy <select>: React reads its options when it mounts.
  const createNode = made.doc.createElement as (tag: string) => FakeNode;
  Object.assign(made.doc, {
    createElement: (tag: string) => Object.assign(createNode(tag), tag === "select" ? { options: [] } : {}),
  });
  root = createRoot(container as unknown as HTMLElement);
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

describe("Add many: YouTube privacy starts on the workspace's choice (2026-11-30)", () => {
  it("starts on Public when the workspace never chose", async () => {
    await mountWithAVideo();
    expect(privacy()).toBe("public");
  }, 10_000);

  it.each(["public", "unlisted", "private"])("starts on %s when the workspace chose it", async (value) => {
    await mountWithAVideo({ youtubePrivacyDefault: value });
    expect(privacy()).toBe(value);
  }, 10_000);
});

// R72 publishing-flow-2 L1: Create says what each choice does; Add many didn't.
describe("Add many: YouTube privacy's help line", () => {
  it("renders under the select", async () => {
    await mountWithAVideo();
    // The field's own box: the nearest one holding both its label and the select.
    let box = byId("bulk-youtube-privacy").parentNode as FakeNode | null;
    while (box && findAll(box, (n) => n.nodeName === "LABEL").length === 0) box = box.parentNode as FakeNode | null;
    const last = box!.childNodes[box!.childNodes.length - 1];
    expect(last?.nodeName).toBe("P");
    expect(last?.textContent).toBe(YOUTUBE_PRIVACY_HELP);
  }, 10_000);
});

// R85: Add many has no made-for-kids choice; its YouTube note says every video goes as not made for kids.
describe("Add many: made for kids", () => {
  it("says the default under YouTube privacy", async () => {
    await mountWithAVideo();
    expect(String(container.textContent)).toContain(BULK_YOUTUBE_KIDS_NOTE);
  }, 10_000);
});
