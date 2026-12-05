import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * R96-O item 1: Reject cancels the member's post for good and emails them, so
 * it asks first. Item 3: the Cancel dialog says how long the post's files stay.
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
// The real dialog renders into a portal; this one shows its text and buttons in place.
vi.mock("@/components/ui/dialog", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/ui/dialog")>();
  const { createElement: h } = await import("react");
  return {
    ...actual,
    ConfirmDialog: ({
      open,
      title,
      description,
      confirmText,
      cancelText,
      onConfirm,
      onOpenChange,
    }: {
      open: boolean;
      title: string;
      description?: ReactNode;
      confirmText?: string;
      cancelText?: string;
      onConfirm: () => unknown;
      onOpenChange: (open: boolean) => void;
    }): ReactNode =>
      open
        ? h(
            "div",
            { "data-dialog": title },
            h("p", null, description ?? ""),
            h("button", { "data-role": "cancel", onClick: () => onOpenChange(false) }, cancelText ?? "Cancel"),
            h(
              "button",
              {
                "data-role": "confirm",
                onClick: async () => {
                  await onConfirm();
                  onOpenChange(false);
                },
              },
              confirmText ?? "Confirm",
            ),
          )
        : null,
  };
});

import { makeDocument, type FakeNode } from "@/components/shell/fakeDom.testkit";
import { ToastProvider } from "@/components/ui/toast";
import type { PostJobDTO } from "@/lib/postsDto";
import { QueueView } from "./queue-view";

let root: Root;
let container: FakeNode;

function post(id: string, caption: string, extra: Partial<PostJobDTO>): PostJobDTO {
  return {
    id,
    status: "draft",
    createdAt: "2026-11-01T00:00:00.000Z",
    updatedAt: "2026-11-01T00:00:00.000Z",
    scheduledFor: null,
    caption,
    platformCaptions: null,
    results: [],
    media: null,
    mediaCount: 1,
    publish: null,
    createdBy: null,
    approvalState: "none",
    ...extra,
  };
}

const fetchMock = vi.fn<(input: unknown, init?: RequestInit) => Promise<Response>>(async (input) => {
  const url = String(input);
  if (url.includes("/approval")) return Response.json({ ok: true, approvalState: "rejected" });
  if (url.startsWith("/api/posts")) {
    return Response.json({
      jobs: [
        post("job-a", "From Sam", { approvalState: "pending", createdBy: { name: "Sam" } }),
        post("job-b", "No name", { approvalState: "pending", createdBy: null }),
        post("job-c", "Later one", { status: "scheduled", scheduledFor: "2099-11-30T15:00:00.000Z" }),
      ],
      workspaceId: "ws-1",
      workspaceMemberCount: 2,
      workspaceRole: "owner",
      workspaceRequireApproval: true,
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

async function click(button: FakeNode) {
  await act(async () => {
    void props(button).onClick({ currentTarget: null });
  });
  await settle();
}

async function pressCardButton(prefix: string) {
  const button = findAll(
    container,
    (n) => n.tagName === "BUTTON" && String(n.attributes?.["aria-label"] ?? "").startsWith(prefix),
  )[0];
  if (!button) throw new Error(`no button ${prefix}`);
  await click(button);
}

function dialog(title: string): FakeNode | undefined {
  return findAll(container, (n) => n.attributes?.["data-dialog"] === title)[0];
}

function dialogButton(title: string, role: "confirm" | "cancel"): FakeNode {
  const node = dialog(title);
  if (!node) throw new Error(`no dialog ${title}`);
  return findAll(node, (n) => n.tagName === "BUTTON" && n.attributes?.["data-role"] === role)[0]!;
}

const approvalCalls = () => fetchMock.mock.calls.filter(([url]) => String(url).includes("/approval"));

async function mount() {
  await act(async () => {
    root.render(createElement(ToastProvider, null, createElement(QueueView as (p: NonNullable<Parameters<typeof QueueView>[0]>) => ReturnType<typeof QueueView>, { workspaceId: "ws-1" })));
  });
  await settle();
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  fetchMock.mockClear();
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

describe("Queue: Reject asks first", () => {
  it("pressing Reject opens the dialog, names the member, and sends nothing", async () => {
    await mount();
    await pressCardButton('Reject "From Sam');
    const shown = dialog("Reject this post?");
    expect(shown).toBeDefined();
    expect(String(shown!.textContent)).toContain(
      // R96-O round 2: the approval route emails only a submitter who is still a member.
      "It won't be published, and Sam is emailed if they're still in this workspace. This can't be undone.",
    );
    expect(dialogButton("Reject this post?", "confirm").textContent).toBe("Reject");
    expect(dialogButton("Reject this post?", "cancel").textContent).toBe("Keep it");
    expect(approvalCalls()).toHaveLength(0);
  }, 10_000);

  it("a post with no name shown says the member who sent it", async () => {
    await mount();
    await pressCardButton('Reject "No name');
    expect(String(dialog("Reject this post?")!.textContent)).toContain(
      "It won't be published, and the member who sent it is emailed if they're still in this workspace. This can't be undone.",
    );
  }, 10_000);

  it("Keep it closes the dialog and sends nothing", async () => {
    await mount();
    await pressCardButton('Reject "From Sam');
    await click(dialogButton("Reject this post?", "cancel"));
    expect(dialog("Reject this post?")).toBeUndefined();
    expect(approvalCalls()).toHaveLength(0);
  }, 10_000);

  it("Reject in the dialog sends the rejection for that post", async () => {
    await mount();
    await pressCardButton('Reject "From Sam');
    await click(dialogButton("Reject this post?", "confirm"));
    const calls = approvalCalls();
    expect(calls).toHaveLength(1);
    expect(String(calls[0]![0])).toBe("/api/posts/job-a/approval");
    expect(JSON.parse(String(calls[0]![1]?.body))).toMatchObject({ decision: "reject" });
  }, 10_000);
});

describe("Queue: the Cancel dialog says how long the files stay", () => {
  it("says the files stay in Media for at least 30 days (R97-F 1: each end of a post stamps them)", async () => {
    await mount();
    await pressCardButton('Cancel "Later one');
    expect(String(dialog("Cancel this scheduled post?")!.textContent)).toContain(
      "It won't be published. You can recreate it later from the Create page; its files stay in Media for at least 30 days.",
    );
  }, 10_000);
});
