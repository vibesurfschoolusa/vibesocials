import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * 2026-12-01: a switch and a new workspace change the session first and load
 * the page after it, so the page's own leave question came too late: Cancel
 * left a Create page on the other workspace's session. The menu now asks
 * before anything is sent, and puts the page's guard back when the request
 * fails.
 */

const { toastError } = vi.hoisted(() => ({ toastError: vi.fn() }));

vi.mock("next/link", async () => {
  const { createElement: h } = await import("react");
  return { default: ({ href, children, ...rest }: { href: string; children: unknown }) => h("a", { href, ...rest }, children as never) };
});
vi.mock("next-auth/react", () => ({ useSession: () => ({ status: "authenticated" }) }));
vi.mock("@/components/signed-in-swap", () => ({ useSignedInAccount: () => ({ name: "Owner", email: "owner@example.test" }) }));
vi.mock("@/components/ui/toast", () => ({ useToast: () => ({ success: vi.fn(), error: toastError }) }));
vi.mock("./install-app", () => ({ InstallInstructionsDialog: () => null, useInstallApp: () => ({ available: false, instructionsOpen: false, setInstructionsOpen() {}, install() {} }) }));
vi.mock("./theme-toggle", () => ({ ThemeToggle: () => null }));

import { makeFocusable, type FocusDoc } from "@/lib/focusDom.testkit";
import { CREATE_LEAVE_MESSAGE, installLeaveGuard } from "@/lib/leaveWarning";

import { makeDocument, type FakeNode } from "./fakeDom.testkit";

import { AccountMenu } from "./account-menu";

let root: Root;
let container: FakeNode;
let sent: { url: string; body: unknown }[];
let postStatus: number;
let winListeners: Map<string, unknown[]>;
let docClickListeners: unknown[];
let confirm: ReturnType<typeof vi.fn>;
let location: { href: string; assign: ReturnType<typeof vi.fn>; reload: ReturnType<typeof vi.fn>; replace: ReturnType<typeof vi.fn> };
let removeGuard: (() => void) | null;

function find(node: FakeNode, test: (n: FakeNode) => boolean): FakeNode | null {
  if (test(node)) return node;
  for (const child of node.childNodes) {
    const hit = find(child, test);
    if (hit) return hit;
  }
  return null;
}

function props(node: FakeNode): Record<string, (arg?: unknown) => unknown> & Record<string, unknown> {
  const key = Object.keys(node).find((k) => k.startsWith("__reactProps$"));
  return node[key as string] as Record<string, (arg?: unknown) => unknown> & Record<string, unknown>;
}

function buttonStarting(text: string): FakeNode {
  const hit = find(container, (n) => n.nodeName === "BUTTON" && (n.textContent as string).trim().startsWith(text));
  if (!hit) throw new Error(`no ${text} button`);
  return hit;
}

function buttonEnding(text: string): FakeNode {
  const hit = find(container, (n) => n.nodeName === "BUTTON" && (n.textContent as string).trim().endsWith(text));
  if (!hit) throw new Error(`no ${text} button`);
  return hit;
}

async function settle() {
  for (let i = 0; i < 5; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

async function click(node: FakeNode) {
  await act(async () => {
    void props(node).onClick({ currentTarget: node, preventDefault() {} });
  });
  await settle();
}

const guardUp = () => (winListeners.get("beforeunload") ?? []).length === 1 && docClickListeners.length === 1;

/** Unsent work on the page: the guard Create and Add many put up. */
function workOnPage(answer: boolean) {
  confirm.mockImplementation(() => answer);
  removeGuard = installLeaveGuard(window, document, CREATE_LEAVE_MESSAGE);
  expect(guardUp()).toBe(true);
}

async function openMenu() {
  await click(find(container, (n) => n.nodeName === "BUTTON" && n.attributes["aria-expanded"] !== undefined)!);
}

const posts = () => sent.filter((s) => s.url !== "/api/workspaces" || s.body !== undefined);

beforeEach(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const made = makeDocument();
  container = made.container;
  makeFocusable(made.doc as unknown as FocusDoc);
  winListeners = new Map();
  docClickListeners = [];
  confirm = vi.fn(() => false);
  location = { href: "http://localhost/posts/new", assign: vi.fn(), reload: vi.fn(), replace: vi.fn() };
  removeGuard = null;
  Object.assign(made.doc.defaultView as object, {
    location,
    confirm,
    addEventListener: (type: string, fn: unknown) => winListeners.set(type, [...(winListeners.get(type) ?? []), fn]),
    removeEventListener: (type: string, fn: unknown) => winListeners.set(type, (winListeners.get(type) ?? []).filter((f) => f !== fn)),
  });
  const docAdd = made.doc.addEventListener as (...args: unknown[]) => void;
  const docRemove = made.doc.removeEventListener as (...args: unknown[]) => void;
  Object.assign(made.doc, {
    addEventListener: (type: string, fn: unknown, ...rest: unknown[]) => {
      if (type === "click") docClickListeners.push(fn);
      else docAdd(type, fn, ...rest);
    },
    removeEventListener: (type: string, fn: unknown, ...rest: unknown[]) => {
      if (type === "click") docClickListeners = docClickListeners.filter((f) => f !== fn);
      else docRemove(type, fn, ...rest);
    },
  });
  vi.stubGlobal("document", made.doc);
  vi.stubGlobal("window", made.doc.defaultView);
  sent = [];
  postStatus = 200;
  toastError.mockReset();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: unknown, init?: { method?: string; body?: string }) => {
      const url = String(input);
      if (init?.method === "POST") {
        sent.push({ url, body: JSON.parse(init.body ?? "{}") });
        if (postStatus !== 200) return Response.json({}, { status: postStatus });
        return Response.json({ ok: true });
      }
      if (url === "/api/workspaces") {
        return Response.json({
          workspaces: [
            { id: "ws-1", name: "Surf Co", role: "owner", isActive: true },
            { id: "ws-2", name: "Client B", role: "owner", isActive: false },
          ],
        });
      }
      return Response.json({});
    }),
  );
  root = createRoot(container as unknown as HTMLElement);
  await act(async () => {
    root.render(createElement(AccountMenu));
  });
  await settle();
});

afterEach(async () => {
  removeGuard?.();
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

describe("Account menu: switching workspace with unsent work on the page", () => {
  it("no work: nothing is asked, and the switch is sent and the page loads as before", async () => {
    await openMenu();
    await click(buttonStarting("Client B"));
    expect(confirm).not.toHaveBeenCalled();
    expect(posts()).toEqual([{ url: "/api/workspaces/switch", body: { workspaceId: "ws-2" } }]);
    expect(location.reload).toHaveBeenCalledTimes(1);
  });

  it("work, Cancel: nothing is sent, the buttons stay usable, and the guard stays up", async () => {
    workOnPage(false);
    await openMenu();
    await click(buttonStarting("Client B"));
    expect(confirm).toHaveBeenCalledWith(CREATE_LEAVE_MESSAGE);
    expect(posts()).toEqual([]);
    expect(buttonStarting("Client B").attributes["aria-disabled"]).toBeUndefined();
    expect(location.reload).not.toHaveBeenCalled();
    expect(guardUp()).toBe(true);
  });

  it("work, OK: the guard is down before the switch is sent, and the page loads with no second question", async () => {
    workOnPage(true);
    await openMenu();
    const guardAtLoad: boolean[] = [];
    location.reload.mockImplementation(() => guardAtLoad.push(guardUp()));
    await click(buttonStarting("Client B"));
    expect(posts()).toEqual([{ url: "/api/workspaces/switch", body: { workspaceId: "ws-2" } }]);
    expect(guardAtLoad).toEqual([false]);
    expect(confirm).toHaveBeenCalledTimes(1);
  });

  it("work, OK, and the switch fails: the guard is back, nothing asked again, and the buttons usable", async () => {
    workOnPage(true);
    postStatus = 500;
    await openMenu();
    await click(buttonStarting("Client B"));
    expect(posts()).toHaveLength(1);
    expect(location.reload).not.toHaveBeenCalled();
    expect(guardUp()).toBe(true);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(buttonStarting("Client B").attributes["aria-disabled"]).toBeUndefined();
  });
});

describe("Account menu: New workspace with unsent work on the page", () => {
  async function createNamed(name: string) {
    await openMenu();
    await click(buttonEnding("New workspace"));
    const field = find(container, (n) => n.nodeName === "INPUT" && n.attributes["aria-label"] === "New workspace name")!;
    await act(async () => {
      props(field).onChange({ target: { value: name } });
    });
    const form = find(container, (n) => n.nodeName === "FORM")!;
    await act(async () => {
      void props(form).onSubmit({ preventDefault() {} });
    });
    await settle();
  }
  const createButton = () => buttonEnding("Create");

  it("no work: nothing is asked, and the workspace is made and Settings loads as before", async () => {
    await createNamed("Client C");
    expect(confirm).not.toHaveBeenCalled();
    expect(posts()).toEqual([{ url: "/api/workspaces", body: { name: "Client C" } }]);
    expect(location.assign).toHaveBeenCalledWith("/settings");
  });

  it("work, Cancel: nothing is sent, Create is not busy, and the guard stays up", async () => {
    workOnPage(false);
    await createNamed("Client C");
    expect(confirm).toHaveBeenCalledWith(CREATE_LEAVE_MESSAGE);
    expect(posts()).toEqual([]);
    expect(location.assign).not.toHaveBeenCalled();
    expect((createButton().textContent as string).trim()).toBe("Create");
    expect(guardUp()).toBe(true);
  });

  it("work, OK: the guard is down before the workspace is made, and Settings loads with no second question", async () => {
    workOnPage(true);
    const guardAtLoad: boolean[] = [];
    location.assign.mockImplementation(() => guardAtLoad.push(guardUp()));
    await createNamed("Client C");
    expect(posts()).toEqual([{ url: "/api/workspaces", body: { name: "Client C" } }]);
    expect(guardAtLoad).toEqual([false]);
    expect(confirm).toHaveBeenCalledTimes(1);
  });

  it("work, OK, and the create fails: the guard is back, nothing asked again", async () => {
    workOnPage(true);
    postStatus = 500;
    await createNamed("Client C");
    expect(posts()).toHaveLength(1);
    expect(location.assign).not.toHaveBeenCalled();
    expect(guardUp()).toBe(true);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect((createButton().textContent as string).trim()).toBe("Create");
  });
});
