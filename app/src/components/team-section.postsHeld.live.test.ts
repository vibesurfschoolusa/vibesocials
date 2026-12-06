import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * R111-A fix round 1: making an owner a member while approval is on holds
 * their scheduled posts (PATCH answers `postsHeld`). The owner who did it is
 * told how many now wait in the Queue. The page harness is the one
 * team-section.inviteClear.live.test.ts uses.
 */

const { confirmProps, toast } = vi.hoisted(() => ({
  confirmProps: [] as Record<string, unknown>[],
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

vi.mock("@/components/ui/dialog", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/ui/dialog")>();
  return {
    ...actual,
    ConfirmDialog: (props: Record<string, unknown>) => {
      confirmProps.push(props);
      return null;
    },
  };
});
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }));
vi.mock("next-auth/react", () => ({ useSession: () => ({ data: { user: { id: "u-ana" } } }), signOut: vi.fn() }));
vi.mock("@/components/ui/toast", () => ({ useToast: () => toast }));

import { makeDocument, type FakeNode } from "@/components/shell/fakeDom.testkit";
import { makeFocusable, type FocusDoc } from "@/lib/focusDom.testkit";
import { installKeeperOnFakePage } from "@/lib/focusKeeperDom.testkit";

import { INVITE_UNREAD_TEXT, postsHeldNotice, TeamSection } from "./team-section";

const MEMBERS = [
  { userId: "u-ana", email: "ana@example.com", name: "Ana", role: "owner", joinedAt: "2026-11-01T10:00:00.000Z" },
  { userId: "u-ben", email: "ben@example.com", name: "Ben", role: "owner", joinedAt: "2026-11-02T10:00:00.000Z" },
  { userId: "u-cy", email: "cy@example.com", name: "Cy", role: "member", joinedAt: "2026-11-03T10:00:00.000Z" },
];

let root: Root;
let container: FakeNode;
let stopKeeper: () => void;
let writeAnswer: Record<string, unknown>;

function all(node: FakeNode, test: (n: FakeNode) => boolean, hits: FakeNode[] = []): FakeNode[] {
  if (test(node)) hits.push(node);
  for (const child of node.childNodes) all(child, test, hits);
  return hits;
}

const labelled = (label: string) => all(container, (n) => n.nodeName === "BUTTON" && n.attributes?.["aria-label"] === label)[0];
const text = () => String(container.textContent);

function props(node: FakeNode): Record<string, (arg?: unknown) => unknown> {
  const key = Object.keys(node).find((k) => k.startsWith("__reactProps$"));
  return node[key as string] as Record<string, (arg?: unknown) => unknown>;
}

async function settle() {
  for (let i = 0; i < 6; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

/** Opens the row's dialog, then confirms it as ConfirmDialog would. */
async function confirmThrough(label: string, title: RegExp) {
  const opener = labelled(label);
  expect(opener, label).toBeDefined();
  await act(async () => {
    void props(opener).onClick({ currentTarget: opener });
  });
  await settle();
  const dialog = [...confirmProps].reverse().find((p) => title.test(String(p.title)) && p.open);
  expect(dialog, String(title)).toBeDefined();
  await act(async () => {
    await (dialog!.onConfirm as () => Promise<void>)();
  });
  await settle();
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const made = makeDocument();
  container = made.container;
  makeFocusable(made.doc as unknown as FocusDoc);
  stopKeeper = installKeeperOnFakePage(made as never).stop;
  vi.stubGlobal("document", made.doc);
  vi.stubGlobal("window", made.doc.defaultView);
  const frames = {
    requestAnimationFrame: (step: () => void) => setTimeout(step, 0),
    cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
    setTimeout,
    clearTimeout,
    // A demotion tells the connect link card (client-links-refresh.ts); nothing listens here.
    dispatchEvent: () => true,
  };
  Object.assign(made.doc.defaultView as object, frames);
  vi.stubGlobal("requestAnimationFrame", frames.requestAnimationFrame);
  vi.stubGlobal("cancelAnimationFrame", frames.cancelAnimationFrame);
  confirmProps.length = 0;
  toast.success.mockReset();
  toast.error.mockReset();
  toast.info.mockReset();
  writeAnswer = {};
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: unknown, init?: { method?: string }) => {
      const url = String(input);
      // The invite read fails at load: a gateway page.
      if (url.startsWith("/api/workspaces/invites")) {
        return new Response("<html>Bad gateway</html>", { status: 502, headers: { "Content-Type": "text/html" } });
      }
      if (url.startsWith("/api/workspaces/members/u-")) return Response.json(writeAnswer);
      if (url.startsWith("/api/workspaces/members")) return Response.json({ members: MEMBERS });
      void init;
      return Response.json({});
    }),
  );
  root = createRoot(container as unknown as HTMLElement);
});

afterEach(async () => {
  await act(async () => root.unmount());
  stopKeeper();
  vi.unstubAllGlobals();
});

async function mount() {
  await act(async () => {
    root.render(createElement(TeamSection, { workspaceId: "ws-1", role: "owner", workspaceName: "Surf Co" }));
  });
  await settle();
  expect(text()).toContain(INVITE_UNREAD_TEXT);
}

describe("postsHeldNotice", () => {
  it("names the person and the count, in the singular for one", () => {
    expect(postsHeldNotice({ postsHeld: 3 }, "Ben")).toBe(
      "3 scheduled posts by Ben now wait for an owner's approval in the Queue.",
    );
    expect(postsHeldNotice({ postsHeld: 1 }, "Ben")).toBe(
      "1 scheduled post by Ben now waits for an owner's approval in the Queue.",
    );
  });

  it("speaks to the owner who made themselves a member", () => {
    expect(postsHeldNotice({ postsHeld: 2 }, null)).toBe(
      "2 of your scheduled posts now wait for an owner's approval in the Queue.",
    );
  });

  it("is null when nothing was held or the answer can't be read", () => {
    expect(postsHeldNotice({ postsHeld: 0 }, "Ben")).toBeNull();
    expect(postsHeldNotice({}, "Ben")).toBeNull();
    expect(postsHeldNotice(null, "Ben")).toBeNull();
    expect(postsHeldNotice({ postsHeld: "3" }, "Ben")).toBeNull();
  });
});

describe("Team: a role change that held posts says so", () => {
  it("Make member: the owner is told how many of that person's posts now wait in the Queue", async () => {
    writeAnswer = { ok: true, role: "member", joinLinksRevoked: 0, postsHeld: 3 };
    await mount();
    await confirmThrough("Make member Ben", /a member\?$/);
    expect(toast.info).toHaveBeenCalledWith("3 scheduled posts by Ben now wait for an owner's approval in the Queue.");
  }, 5_000);

  it("nothing held: no such message", async () => {
    writeAnswer = { ok: true, role: "member", joinLinksRevoked: 0 };
    await mount();
    await confirmThrough("Make member Ben", /a member\?$/);
    expect(toast.info).not.toHaveBeenCalledWith(expect.stringContaining("approval in the Queue"));
  }, 5_000);
});
