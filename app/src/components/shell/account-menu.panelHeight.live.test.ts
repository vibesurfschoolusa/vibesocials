import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * R77-U 1: the account panel hung off the sticky bar with no height limit, so
 * with several workspaces Sign out, Help, Contact us, Theme and New workspace
 * fell below the screen. The panel is now never taller than the window and
 * scrolls, and the workspace list scrolls on its own so the rest stays put.
 */

vi.mock("next/link", async () => {
  const { createElement: h } = await import("react");
  return { default: ({ href, children, ...rest }: { href: string; children: unknown }) => h("a", { href, ...rest }, children as never) };
});
vi.mock("next-auth/react", () => ({ useSession: () => ({ status: "authenticated" }) }));
vi.mock("@/components/signed-in-swap", () => ({ useSignedInAccount: () => ({ name: "Owner", email: "owner@example.test" }) }));
vi.mock("@/components/ui/toast", () => ({ useToast: () => ({ success: vi.fn(), error: vi.fn() }) }));
vi.mock("./install-app", () => ({ InstallInstructionsDialog: () => null, useInstallApp: () => ({ available: false, instructionsOpen: false, setInstructionsOpen() {}, install() {} }) }));
vi.mock("./theme-toggle", () => ({ ThemeToggle: () => null }));

import { readFileSync } from "node:fs";

import { makeFocusable, type FocusDoc } from "@/lib/focusDom.testkit";

import { makeDocument, type FakeNode } from "./fakeDom.testkit";

import { AccountMenu } from "./account-menu";

let root: Root;
let container: FakeNode;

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

function classes(node: FakeNode): string[] {
  return String(node.attributes.class ?? node.className ?? "").split(/\s+/);
}

function text(node: FakeNode): string {
  return String(node.textContent ?? "");
}

async function settle() {
  for (let i = 0; i < 5; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

async function openWith(count: number) {
  const workspaces = Array.from({ length: count }, (_, i) => ({
    id: `ws-${i + 1}`,
    name: `Client ${i + 1}`,
    role: "owner",
    isActive: i === 0,
  }));
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: unknown) =>
      String(input) === "/api/workspaces" ? Response.json({ workspaces }) : Response.json({}),
    ),
  );
  root = createRoot(container as unknown as HTMLElement);
  await act(async () => {
    root.render(createElement(AccountMenu));
  });
  await settle();
  const toggle = find(container, (n) => n.nodeName === "BUTTON" && n.attributes["aria-expanded"] !== undefined)!;
  await act(async () => {
    void props(toggle).onClick({ currentTarget: toggle, preventDefault() {} });
  });
  await settle();
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const made = makeDocument();
  container = made.container;
  makeFocusable(made.doc as unknown as FocusDoc);
  vi.stubGlobal("document", made.doc);
  vi.stubGlobal("window", made.doc.defaultView);
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

describe("Account menu panel height", () => {
  it.each([1, 8, 25])("with %i workspaces, every item is inside a panel no taller than the window", async (count) => {
    await openWith(count);
    const panel = find(container, (n) => n.attributes.role === "group" && n.attributes["aria-label"] === "Account")!;
    expect(panel).not.toBeNull();
    // The bar is h-16 and the panel starts just under the button: 5rem keeps a gap below it.
    expect(classes(panel)).toEqual(expect.arrayContaining(["max-h-[calc(100dvh_-_5rem)]", "overflow-y-auto"]));

    for (const label of ["Theme", "New workspace", "Help", "Contact us", "Sign out"]) {
      expect(find(panel, (n) => n.nodeType === 1 && n.childNodes.length > 0 && text(n).trim().endsWith(label)), label).not.toBeNull();
    }

    const list = find(panel, (n) => n.attributes["aria-label"] === "Switch workspace");
    if (count === 1) {
      expect(list).toBeNull();
      return;
    }
    expect(list).not.toBeNull();
    const rows = list!.childNodes.filter((n) => n.nodeName === "BUTTON");
    expect(rows.map(text).map((t) => t.replace(/(Owner|Member)$/, ""))).toEqual(
      Array.from({ length: count }, (_, i) => `Client ${i + 1}`),
    );
    // Only the list scrolls, so Sign out and the rest stay in view; it keeps two rows on a short window.
    expect(classes(list!)).toEqual(
      expect.arrayContaining(["max-h-[max(4rem,calc(100dvh_-_31rem))]", "overflow-y-auto"]),
    );
    expect(text(list!)).not.toContain("Sign out");
    expect(text(list!)).not.toContain("New workspace");
  });

  it("never stops the browser scrolling a focused item into view", () => {
    const source = readFileSync(new URL("./account-menu.tsx", import.meta.url), "utf8");
    expect(source).not.toContain("preventScroll");
  });
});
