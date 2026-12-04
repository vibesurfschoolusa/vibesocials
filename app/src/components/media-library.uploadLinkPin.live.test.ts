import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * R79-O: Create, Replace and Turn off on the client upload link send the link
 * the panel shows, so a Media page left open never turns off the link a
 * co-owner just sent a client. A 409 LINK_REPLACED reads the link again.
 */

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }));
const toastError = vi.fn();
vi.mock("@/components/ui/toast", () => ({ useToast: () => ({ success: vi.fn(), error: toastError }) }));
vi.mock("@vercel/blob/client", () => ({ upload: vi.fn() }));

import { makeDocument, type FakeNode } from "@/components/shell/fakeDom.testkit";

import { UploadLinkPanel, uploadLinkCreateBody, uploadLinkTurnOffBody } from "./media-library";

const LINK = { id: "link-1", url: "https://app.example/u/OLD", uploadCount: 0, lastUsedAt: null, createdAt: "2026-11-10T10:00:00.000Z" };

describe("the bodies carry the link shown", () => {
  it("Replace sends the shown link's id; Create with none shown sends null", () => {
    expect(uploadLinkCreateBody("ws-1", LINK)).toEqual({ workspaceId: "ws-1", replacesId: "link-1" });
    expect(uploadLinkCreateBody("ws-1", null)).toEqual({ workspaceId: "ws-1", replacesId: null });
  });

  it("Turn off sends the shown link's id", () => {
    expect(uploadLinkTurnOffBody("ws-1", LINK)).toEqual({ workspaceId: "ws-1", id: "link-1" });
  });

  it("a link from an older answer (no id): the workspace only, as before", () => {
    const { id: _id, ...older } = LINK;
    void _id;
    expect(uploadLinkCreateBody("ws-1", older)).toEqual({ workspaceId: "ws-1" });
    expect(uploadLinkTurnOffBody("ws-1", older)).toEqual({ workspaceId: "ws-1" });
  });
});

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

async function settle() {
  for (let i = 0; i < 5; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const made = makeDocument();
  container = made.container;
  vi.stubGlobal("window", made.doc.defaultView);
  vi.stubGlobal("document", made.doc);
  fetchMock.mockReset();
  toastError.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  root = createRoot(container as unknown as HTMLElement);
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

describe("Create on a page that showed no link, after a co-owner made one", () => {
  it("is refused, says so, and the card shows the co-owner's link", async () => {
    const sentence =
      "A newer upload link was made since this page loaded, and it still works. Check the link shown now, then replace it if you meant to.";
    const newer = { ...LINK, id: "link-2", url: "https://app.example/u/NEW" };
    fetchMock
      .mockResolvedValueOnce(Response.json({ link: null }))
      .mockResolvedValueOnce(Response.json({ error: sentence, code: "LINK_REPLACED" }, { status: 409 }))
      .mockResolvedValueOnce(Response.json({ link: newer }));
    await act(async () => {
      root.render(createElement(UploadLinkPanel, { workspaceId: "ws-1" }));
    });
    await settle();

    const create = find(container, (n) => n.nodeName === "BUTTON" && (n.textContent as string).trim() === "Create link");
    expect(create).not.toBeNull();
    await act(async () => {
      props(create as FakeNode).onClick?.();
    });
    await settle();

    const post = fetchMock.mock.calls[1];
    expect(post[1].method).toBe("POST");
    expect(JSON.parse(post[1].body as string)).toEqual({ workspaceId: "ws-1", replacesId: null });
    expect(toastError).toHaveBeenCalledWith(sentence);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    const input = find(container, (n) => n.nodeName === "INPUT");
    expect((input as FakeNode & { value?: string })?.attributes.value ?? (input as { value?: string })?.value).toBe(newer.url);
  });
});
