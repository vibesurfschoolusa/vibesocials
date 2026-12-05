import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * R106-A L2: what Add many kept in this browser (lib/bulkDraft.ts: captions,
 * descriptions, file addresses) goes with a successful deletion, by Create's
 * rules: every batch of the deleted account, every batch of the deleted
 * workspace, nobody else's. A refused deletion keeps them.
 */

vi.mock("@/components/ui/dialog", () => {
  const pass = ({ children }: { children?: ReactNode }) => children ?? null;
  return {
    Dialog: ({ open, children }: { open: boolean; children?: ReactNode }) => (open ? children : null),
    DialogBody: pass,
    DialogDescription: pass,
    DialogFooter: pass,
    DialogHeader: pass,
    DialogTitle: pass,
    ConfirmDialog: () => null,
  };
});
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }));
vi.mock("next-auth/react", () => ({ useSession: () => ({ data: { user: { id: "u-1" } } }), signOut: vi.fn() }));
vi.mock("@/components/ui/toast", () => ({ useToast: () => ({ success: vi.fn(), error: vi.fn() }) }));
vi.mock("@/lib/signOutChecked", () => ({ signOutChecked: () => Promise.resolve("signed-out") }));
vi.mock("@/lib/afterWorkspaceChange", () => ({ afterWorkspaceChange: vi.fn() }));

import { makeDocument, type FakeNode } from "@/components/shell/fakeDom.testkit";
import { bulkDraftKey } from "@/lib/bulkDraft";
import { createDraftKey } from "@/lib/createDraft";

import { AccountSection } from "./account-section";
import { DeleteWorkspace } from "./team-section";

let root: Root;
let container: FakeNode;
let store: Map<string, string>;
const fetchMock = vi.fn();

function find(node: FakeNode, test: (n: FakeNode) => boolean): FakeNode | null {
  if (test(node)) return node;
  for (const child of node.childNodes) {
    const hit = find(child, test);
    if (hit) return hit;
  }
  return null;
}
function buttons(text: string): FakeNode[] {
  const hits: FakeNode[] = [];
  find(container, (n) => {
    if (n.nodeName === "BUTTON" && (n.textContent as string).trim() === text) hits.push(n);
    return false;
  });
  return hits;
}
function props(node: FakeNode): Record<string, (arg?: unknown) => unknown> {
  const key = Object.keys(node).find((k) => k.startsWith("__reactProps$"));
  return node[key as string] as Record<string, (arg?: unknown) => unknown>;
}
async function settle() {
  for (let i = 0; i < 5; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}
async function press(node: FakeNode) {
  await act(async () => {
    void props(node).onClick({ currentTarget: node, preventDefault() {} });
  });
  await settle();
}
async function type(id: string, value: string) {
  const node = find(container, (n) => n.nodeName === "INPUT" && n.attributes.id === id) as FakeNode;
  await act(async () => {
    props(node).onChange({ target: { value } });
  });
}

const DRAFT = JSON.stringify({ savedAt: Date.now(), caption: "Hi", overrides: null, deselected: [], media: null });
const KEYS = [
  bulkDraftKey("ws-1", "u-1"),
  bulkDraftKey("ws-2", "u-1"),
  bulkDraftKey("ws-1", "u-2"),
  bulkDraftKey("ws-3", "u-2"),
  "vs:bulk-draft:v9:ws-2:u-1",
  createDraftKey("ws-1", "u-1"),
  "other-app",
];

function storage(throws = false) {
  const fail = () => {
    throw new Error("denied");
  };
  return {
    getItem: (key: string) => (throws ? fail() : (store.get(key) ?? null)),
    setItem: (key: string, value: string) => (throws ? fail() : void store.set(key, value)),
    removeItem: (key: string) => (throws ? fail() : void store.delete(key)),
    get length() {
      return throws ? fail() : store.size;
    },
    key: (index: number) => (throws ? fail() : ([...store.keys()][index] ?? null)),
  };
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const made = makeDocument();
  container = made.container;
  store = new Map(KEYS.map((key) => [key, DRAFT]));
  Object.assign(made.doc.defaultView as object, {
    requestAnimationFrame: (run: () => void) => setTimeout(run, 0),
    cancelAnimationFrame: clearTimeout,
    setTimeout,
    clearTimeout,
    localStorage: storage(),
  });
  vi.stubGlobal("window", made.doc.defaultView);
  vi.stubGlobal("document", made.doc);
  vi.stubGlobal("navigator", { onLine: true });
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  root = createRoot(container as unknown as HTMLElement);
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

async function deleteAccount() {
  await act(async () => {
    root.render(
      createElement(AccountSection, {
        email: "owner@example.test",
        hasPassword: true,
        deletion: { deleteWorkspaces: [], leaveWorkspaces: [], refusal: null },
      }),
    );
  });
  await press(buttons("Delete account")[0]);
  await type("delete-account-confirm", "secret");
  await press(buttons("Delete account")[1]);
}

async function deleteWorkspace() {
  await act(async () => {
    root.render(
      createElement(DeleteWorkspace, {
        workspaceId: "ws-1",
        workspaceName: "Surf Co",
        deletion: { memberCount: 1, scheduledCount: 0, refusal: null },
      }),
    );
  });
  await press(buttons("Delete this workspace")[0]);
  await type("delete-workspace-confirm", "Surf Co");
  await press(buttons("Delete workspace")[0]);
}

describe("account deletion and Add many's kept batches", () => {
  it("success: every batch of that person goes, in every workspace and version; another person's stay", async () => {
    fetchMock.mockImplementation(() => Promise.resolve(Response.json({ ok: true })));
    await deleteAccount();
    expect([...store.keys()].sort()).toEqual([bulkDraftKey("ws-1", "u-2"), bulkDraftKey("ws-3", "u-2"), "other-app"].sort());
  });

  it("refused: all kept", async () => {
    fetchMock.mockImplementation(() => Promise.resolve(Response.json({ error: "That password isn't right." }, { status: 400 })));
    await deleteAccount();
    expect(store.size).toBe(KEYS.length);
  });
});

describe("workspace deletion and Add many's kept batches", () => {
  it("success: every batch of that workspace goes, for every person; other workspaces' stay", async () => {
    fetchMock.mockImplementation(() => Promise.resolve(Response.json({ ok: true })));
    await deleteWorkspace();
    expect([...store.keys()].sort()).toEqual(
      [bulkDraftKey("ws-2", "u-1"), bulkDraftKey("ws-3", "u-2"), "vs:bulk-draft:v9:ws-2:u-1", "other-app"].sort(),
    );
  });

  it("refused: all kept", async () => {
    fetchMock.mockImplementation(() => Promise.resolve(Response.json({ error: "Type the workspace name exactly." }, { status: 400 })));
    await deleteWorkspace();
    expect(store.size).toBe(KEYS.length);
  });
});
