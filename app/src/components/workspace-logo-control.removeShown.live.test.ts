import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * R79-O: Remove sends the logo the control shows, so a Settings page left
 * open never removes a co-owner's newer logo. A 409 LOGO_CHANGED shows the
 * current logo and the sentence.
 */

const refresh = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh }) }));

import { makeDocument, type FakeNode } from "@/components/shell/fakeDom.testkit";

import { WorkspaceLogoControl } from "./workspace-logo-control";

const OLD = "https://abc.public.blob.vercel-storage.com/logos/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.png";
const NEWER = "https://abc.public.blob.vercel-storage.com/logos/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.png";
const CHANGED =
  "The logo was changed on another page since this one loaded, so it was not removed. The current logo is shown now; remove it if you meant to.";

let root: Root;
let container: FakeNode;
const fetchMock = vi.fn();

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

async function pressRemove() {
  await act(async () => {
    root.render(createElement(WorkspaceLogoControl, { logoUrl: OLD, isOwner: true, workspaceId: "ws-1" }));
  });
  const remove = find(container, (n) => n.nodeName === "BUTTON" && (n.textContent as string).trim() === "Remove");
  expect(remove).not.toBeNull();
  await act(async () => {
    props(remove as FakeNode).onClick?.();
  });
  for (let i = 0; i < 5; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

const imgSrc = () => find(container, (n) => n.nodeName === "IMG")?.attributes.src ?? null;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const made = makeDocument();
  container = made.container;
  vi.stubGlobal("window", made.doc.defaultView);
  vi.stubGlobal("document", made.doc);
  fetchMock.mockReset();
  refresh.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  root = createRoot(container as unknown as HTMLElement);
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

describe("Remove: only the logo shown", () => {
  it("sends the shown logo; removed: no logo shown", async () => {
    fetchMock.mockResolvedValue(Response.json({ logoUrl: null }));
    await pressRemove();
    const [, init] = fetchMock.mock.calls[0];
    expect(init.method).toBe("DELETE");
    expect(JSON.parse(init.body as string)).toEqual({ logoUrl: OLD });
    expect(imgSrc()).toBeNull();
  });

  it("a co-owner's newer logo: the sentence, and the newer logo shown", async () => {
    fetchMock.mockResolvedValue(Response.json({ error: CHANGED, code: "LOGO_CHANGED", logoUrl: NEWER }, { status: 409 }));
    await pressRemove();
    expect(find(container, (n) => n.attributes.role === "alert")?.textContent).toBe(CHANGED);
    expect(imgSrc()).toBe(NEWER);
    expect(refresh).toHaveBeenCalled();
  });
});
