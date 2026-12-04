import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * R88-P item 6: the Queue's Edit dialog says which platforms will shorten the
 * caption, by the rule Create's preview uses, and says nothing when none will.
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
vi.mock("@/lib/focusAfter", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/focusAfter")>()),
  focusAfterPress: () => () => {},
}));
vi.mock("@/components/ui/dialog", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/ui/dialog")>();
  const { createElement: h } = await import("react");
  return {
    ...actual,
    Dialog: ({ open, children }: { open: boolean; children: ReactNode }): ReactNode => (open ? h("div", { "data-dialog": "edit" }, children) : null),
    DialogTitle: ({ children }: { children: ReactNode }): ReactNode => h("h2", null, children),
  };
});

import { makeDocument, type FakeNode } from "@/components/shell/fakeDom.testkit";
import { ToastProvider } from "@/components/ui/toast";
import type { PostJobDTO } from "@/lib/postsDto";
import { QueueView } from "./queue-view";

let root: Root;
let container: FakeNode;

const LONG = `Morning caption ${"word ".repeat(400).trim()}`;

function scheduled(): PostJobDTO {
  return {
    id: "job-a",
    status: "scheduled",
    createdAt: "2026-11-01T00:00:00.000Z",
    updatedAt: "2026-12-01T08:00:00.000Z",
    scheduledFor: "2099-01-01T10:00:00.000Z",
    caption: LONG,
    platformCaptions: null,
    results: [],
    media: null,
    mediaCount: 1,
    publish: {
      targetPlatforms: ["x", "linkedin", "google_business_profile"],
      youtubePrivacy: null,
      tiktokPrivacy: null,
      googlePostType: null,
      googleButton: null,
    },
    createdBy: null,
    approvalState: "none",
  };
}

const fetchMock = vi.fn(async (input: unknown) => {
  const url = String(input);
  if (url.startsWith("/api/posts/job-a")) return Response.json({ postJob: { baseCaption: LONG }, results: [] });
  if (url.startsWith("/api/posts")) {
    return Response.json({
      jobs: [scheduled()],
      workspaceId: "ws-1",
      workspaceMemberCount: 1,
      workspaceRole: "owner",
      workspaceRequireApproval: false,
      nextCursor: null,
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

function dialog(): FakeNode {
  const found = findAll(container, (n) => n.attributes?.["data-dialog"] === "edit")[0];
  if (!found) throw new Error("no Edit dialog");
  return found;
}

function shortenedLine(): string | null {
  const found = findAll(dialog(), (n) => n.attributes?.id === "queue-edit-shortened")[0];
  return found ? String(found.textContent) : null;
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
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

describe("Queue Edit: the shortened line", () => {
  it("names X and Google Business Profile for a long caption, and nothing once it is short", async () => {
    await act(async () => {
      root.render(
        createElement(
          ToastProvider,
          null,
          createElement(QueueView as (p: NonNullable<Parameters<typeof QueueView>[0]>) => ReturnType<typeof QueueView>, {
            workspaceId: "ws-1",
          }),
        ),
      );
    });
    await settle();
    const edit = findAll(
      container,
      (n) => n.tagName === "BUTTON" && String(n.attributes?.["aria-label"] ?? "").startsWith('Edit "Morning caption'),
    )[0];
    if (!edit) throw new Error("no Edit button");
    await act(async () => {
      void props(edit).onClick({ currentTarget: null });
    });
    await settle();

    expect(shortenedLine()).toBe("Will be shortened for X and Google Business Profile.");

    const caption = findAll(dialog(), (n) => n.attributes?.id === "queue-edit-caption")[0];
    await act(async () => {
      props(caption).onChange({ target: { value: "Short now" } });
    });
    await settle();

    expect(shortenedLine()).toBeNull();
  }, 10_000);
});
