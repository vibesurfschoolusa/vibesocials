import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * R96-O item 2: a failed post can't be retried once its file is deleted. The
 * route refuses the first delete of a file a failed post uses with how many
 * (MEDIA_USED_BY_FAILED_POSTS); the dialog then says so and stays open, and the
 * next Delete sends the delete anyway. Item 3: the Media page says which files
 * are removed after 30 days.
 */
const h = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }));
vi.mock("next/image", async () => {
  const { createElement: el } = await import("react");
  return { default: (props: { alt?: string }) => el("img", { alt: props.alt }) };
});
vi.mock("@/components/ui/toast", () => ({ useToast: () => ({ success: h.success, error: h.error }) }));
// The real dialog renders into a portal; this one shows its text and confirm in place,
// and stays open when onConfirm throws, as the real one does.
vi.mock("@/components/ui/dialog", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/ui/dialog")>();
  const { createElement: el } = await import("react");
  return {
    ...actual,
    ConfirmDialog: ({
      open,
      title,
      description,
      onConfirm,
      onOpenChange,
    }: {
      open: boolean;
      title: string;
      description?: ReactNode;
      onConfirm: () => unknown;
      onOpenChange: (open: boolean) => void;
    }): ReactNode =>
      open
        ? el(
            "div",
            { "data-dialog": title },
            el("p", null, description ?? ""),
            el("button", { "data-role": "cancel", onClick: () => onOpenChange(false) }, "Cancel"),
            el(
              "button",
              {
                "data-role": "confirm",
                onClick: async () => {
                  try {
                    await onConfirm();
                    onOpenChange(false);
                  } catch {
                    // Stays open, as ConfirmDialog does.
                  }
                },
              },
              "Delete",
            ),
          )
        : null,
  };
});

import { makeDocument, type FakeNode } from "@/components/shell/fakeDom.testkit";

import { MediaLibrary } from "./media-library";

let root: Root;
let container: FakeNode;
const fetchMock = vi.fn();
let deleteAnswers: Array<() => Response>;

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
  for (let i = 0; i < 6; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

async function click(node: FakeNode) {
  await act(async () => {
    void props(node).onClick();
  });
  await settle();
}

const dialog = () => find(container, (n) => n.attributes?.["data-dialog"] === "Delete this media?");
const confirmButton = () => find(dialog()!, (n) => n.nodeName === "BUTTON" && n.attributes?.["data-role"] === "confirm")!;
const deleteCalls = () =>
  fetchMock.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === "DELETE").map(([url]) => String(url));

const FAILED_TEXT =
  "2 failed posts use this file. After you delete it they can't be retried. To delete it anyway, press Delete again. If this message comes back, reload the page and delete it again.";

beforeEach(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const made = makeDocument();
  container = made.container;
  vi.stubGlobal("window", made.doc.defaultView);
  vi.stubGlobal("document", made.doc);
  h.success.mockReset();
  h.error.mockReset();
  deleteAnswers = [];
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (url: string | URL, init?: RequestInit) => {
    const path = String(url);
    if (init?.method === "DELETE") return deleteAnswers.shift()!();
    if (path.startsWith("/api/media?")) {
      return Response.json({
        items: [
          {
            id: "m-1",
            storageLocation: "https://blob.example/a.jpg",
            originalFilename: "beach.jpg",
            mimeType: "image/jpeg",
            sizeBytes: 10,
            baseCaption: "",
            perPlatformOverrides: null,
            createdAt: "2026-11-21T12:00:00.000Z",
            lastUsedAt: "2026-11-21T12:00:00.000Z",
          },
        ],
        nextCursor: null,
      });
    }
    return Response.json({ link: null });
  });
  vi.stubGlobal("fetch", fetchMock);
  root = createRoot(container as unknown as HTMLElement);
  await act(async () => {
    root.render(createElement(MediaLibrary, { workspaceId: "ws-1" }));
  });
  await settle();
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

async function openDelete() {
  const button = find(container, (n) => n.nodeName === "BUTTON" && String(n.attributes?.["aria-label"] ?? "").startsWith("Delete "))!;
  await click(button);
}

describe("Media: deleting a file failed posts use", () => {
  it("the first Delete is refused with the count: the dialog says it, stays open, and toasts nothing", async () => {
    deleteAnswers.push(() =>
      Response.json({ error: FAILED_TEXT, code: "MEDIA_USED_BY_FAILED_POSTS", failedPostCount: 2 }, { status: 409 }),
    );
    await openDelete();
    expect(String(dialog()!.textContent)).not.toContain("failed post");
    await click(confirmButton());
    expect(dialog()).not.toBeNull();
    expect(String(dialog()!.textContent)).toContain(FAILED_TEXT);
    expect(h.error).not.toHaveBeenCalled();
    expect(deleteCalls()).toEqual(["/api/media/m-1?workspaceId=ws-1"]);
  });

  it("the next Delete sends the delete anyway and the file goes", async () => {
    deleteAnswers.push(
      () => Response.json({ error: FAILED_TEXT, code: "MEDIA_USED_BY_FAILED_POSTS", failedPostCount: 2 }, { status: 409 }),
      () => Response.json({ ok: true }),
    );
    await openDelete();
    await click(confirmButton());
    await click(confirmButton());
    expect(deleteCalls()).toEqual(["/api/media/m-1?workspaceId=ws-1", "/api/media/m-1?failedPostsOk=1&workspaceId=ws-1"]);
    expect(dialog()).toBeNull();
    expect(h.success).toHaveBeenCalledWith("Media deleted.");
  });

  it("closed and opened again, the dialog starts over: no line, and the first Delete asks again", async () => {
    const refusal = () =>
      Response.json({ error: FAILED_TEXT, code: "MEDIA_USED_BY_FAILED_POSTS", failedPostCount: 2 }, { status: 409 });
    deleteAnswers.push(refusal, refusal);
    await openDelete();
    await click(confirmButton());
    await click(find(dialog()!, (n) => n.nodeName === "BUTTON" && n.attributes?.["data-role"] === "cancel")!);
    expect(dialog()).toBeNull();
    await openDelete();
    expect(String(dialog()!.textContent)).not.toContain("failed post");
    await click(confirmButton());
    expect(deleteCalls()).toEqual(["/api/media/m-1?workspaceId=ws-1", "/api/media/m-1?workspaceId=ws-1"]);
  });
});

describe("Media: the retention note", () => {
  it("says files used in a post go 30 days after they were last added to one, and others stay", () => {
    const text = String(container.textContent).replace(/\s+/g, " ");
    expect(text).toContain(
      "Files used in a post (published, failed or cancelled) are removed 30 days after they were last added to a post. Files never used in a post stay until you delete them.",
    );
  });
});
