import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * R77-Q: the Queue's pages come newest-created first (GET /api/posts pages by
 * createdAt), but it shows posts soonest-due first, so a post due next week
 * can sit behind Load more while the list looks complete. Whenever more pages
 * exist, the list and the calendar say so beside Load more.
 */

vi.mock("next/link", async () => {
  const { createElement: h } = await import("react");
  return { default: ({ href, children, ...rest }: { href: string; children: unknown }) => h("a", { href, ...rest }, children as never) };
});
vi.mock("next/navigation", () => ({ useSearchParams: () => new URLSearchParams(), useRouter: () => ({ push() {}, refresh() {} }) }));
vi.mock("@/hooks/useConnections", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/hooks/useConnections")>()),
  useConnections: () => ({ connections: [], loading: false, error: null, reload: () => {} }),
}));

import { makeDocument, type FakeNode } from "@/components/shell/fakeDom.testkit";
import { ToastProvider } from "@/components/ui/toast";
import type { PostJobDTO } from "@/lib/postsDto";
import { QueueView } from "./queue-view";

let root: Root;
let container: FakeNode;

function scheduled(n: number): PostJobDTO {
  const now = new Date();
  return {
    id: `job-${n}`,
    status: "scheduled",
    createdAt: "2026-11-01T00:00:00.000Z",
    updatedAt: "2026-11-01T00:00:00.000Z",
    scheduledFor: new Date(now.getFullYear(), now.getMonth() + 1, n, 12, 0).toISOString(),
    caption: `Post ${n}`,
    platformCaptions: null,
    results: [],
    media: null,
    mediaCount: 1,
    publish: null,
    createdBy: null,
    approvalState: "none",
  };
}

/** The server's posts; a page is one of them, its cursor the offset. */
let store: PostJobDTO[] = [];

const fetchMock = vi.fn(async (input: unknown) => {
  const url = String(input);
  if (url.startsWith("/api/posts")) {
    const cursor = new URLSearchParams(url.split("?")[1]).get("cursor");
    const from = cursor ? Number(cursor) : 0;
    return Response.json({
      jobs: store.slice(from, from + 1),
      workspaceId: "ws-1",
      workspaceMemberCount: 1,
      workspaceRole: "owner",
      workspaceRequireApproval: false,
      nextCursor: from + 1 < store.length ? String(from + 1) : null,
    });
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
async function settle() {
  for (let i = 0; i < 8; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}
async function click(node: FakeNode | undefined, what: string) {
  if (!node) throw new Error(`no ${what}`);
  await act(async () => {
    void props(node).onClick({ currentTarget: null });
  });
  await settle();
}
const buttons = (test: (n: FakeNode) => boolean) => findAll(container, (n) => n.tagName === "BUTTON" && test(n));
const loadMore = () => buttons((n) => String(n.textContent).includes("Load more"));
const text = () => String(container.textContent);

/** The Load more control and the sentence share one parent, so they sit side by side. */
function noteBesideLoadMore(sentence: string): boolean {
  const button = loadMore()[0];
  if (!button?.parentNode) return false;
  return String((button.parentNode as FakeNode).textContent).includes(sentence);
}

async function mount() {
  await act(async () => {
    root.render(createElement(ToastProvider, null, createElement(QueueView as (p: NonNullable<Parameters<typeof QueueView>[0]>) => ReturnType<typeof QueueView>, { workspaceId: "ws-1" })));
  });
  await settle();
}

const FIRST_PAGE_NOTE = "Showing the 50 most recently created. Load more to see all planned posts.";

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  store = [];
  const made = makeDocument();
  container = made.container;
  vi.stubGlobal("window", made.doc.defaultView);
  vi.stubGlobal("document", made.doc);
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("requestAnimationFrame", (step: () => void) => setTimeout(step, 0));
  vi.stubGlobal("cancelAnimationFrame", (id: number) => clearTimeout(id));
  Object.assign(made.doc.defaultView as object, {
    matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }),
    location: { href: "http://localhost/queue" },
    localStorage: { getItem: () => null, setItem() {} },
  });
  root = createRoot(container as unknown as HTMLElement);
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

describe("Queue: more pages exist", () => {
  it("list: says the posts shown are the most recently created, beside Load more", async () => {
    store = [scheduled(1), scheduled(2)];
    await mount();
    expect(loadMore()).toHaveLength(1);
    expect(text()).toContain(FIRST_PAGE_NOTE);
    expect(noteBesideLoadMore(FIRST_PAGE_NOTE)).toBe(true);
  }, 10_000);

  it("calendar: says the same beside Load more", async () => {
    store = [scheduled(1), scheduled(2)];
    await mount();
    await click(buttons((n) => n.textContent === "Calendar")[0], "Calendar toggle");
    expect(buttons((n) => n.attributes?.["aria-label"] === "Previous month")).toHaveLength(1);
    expect(loadMore()).toHaveLength(1);
    expect(noteBesideLoadMore(FIRST_PAGE_NOTE)).toBe(true);
  }, 10_000);

  it("after Load more with still more to come: counts the pages shown", async () => {
    store = [scheduled(1), scheduled(2), scheduled(3)];
    await mount();
    await click(loadMore()[0], "Load more");
    expect(text()).toContain("Post 2");
    expect(text()).toContain("Showing the 100 most recently created. Load more to see all planned posts.");
    expect(text()).not.toContain(FIRST_PAGE_NOTE);
  }, 10_000);

  it("the last page: no note and no Load more", async () => {
    store = [scheduled(1), scheduled(2)];
    await mount();
    await click(loadMore()[0], "Load more");
    expect(loadMore()).toHaveLength(0);
    expect(text()).not.toContain("most recently created");
  }, 10_000);

  it("a single page: no note", async () => {
    store = [scheduled(1)];
    await mount();
    expect(text()).toContain("Post 1");
    expect(text()).not.toContain("most recently created");
  }, 10_000);
});
