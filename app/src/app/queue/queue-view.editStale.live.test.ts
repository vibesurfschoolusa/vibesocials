import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * R78-E: a stale page never overwrites newer work. The Edit dialog sends only
 * what the person changed in it, with the version it showed (`shownUpdatedAt`),
 * so a Queue opened in the morning that moves a post by an hour does not write
 * the morning's caption back over a teammate's fix.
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
// Focus after the press has its own suite (focusAfter.test.ts); the fake DOM has no layout for it.
vi.mock("@/lib/focusAfter", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/focusAfter")>()),
  focusAfterPress: () => () => {},
}));
// The dialog drawn in place (no portal), so its text can be read.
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

const SHOWN = "2026-12-01T08:00:00.000Z";
const WRITTEN = "2026-12-01T09:00:00.000Z";
const AT = "2099-01-01T10:00:00.000Z";

function scheduled(): PostJobDTO {
  return {
    id: "job-a",
    status: "scheduled",
    createdAt: "2026-11-01T00:00:00.000Z",
    updatedAt: SHOWN,
    scheduledFor: AT,
    caption: "Morning caption",
    platformCaptions: { x: "For X" },
    results: [],
    media: null,
    mediaCount: 1,
    publish: { targetPlatforms: ["x", "linkedin"], youtubePrivacy: null, tiktokPrivacy: null, googlePostType: null, googleButton: null },
    createdBy: null,
    approvalState: "none",
  };
}

type Answer = () => Response;
const patchAnswers: Answer[] = [];
/** How the dialog's own read of the post answers: its stored caption, or a failure. */
let readAnswer: Answer = () => Response.json({ postJob: { baseCaption: "Morning caption" }, results: [] });
const patches: Record<string, unknown>[] = [];
let listReads = 0;

const fetchMock = vi.fn(async (input: unknown, init?: { method?: string; body?: string }) => {
  const url = String(input);
  const method = init?.method ?? "GET";
  if (method === "PATCH") {
    patches.push(JSON.parse(init?.body ?? "{}") as Record<string, unknown>);
    return (patchAnswers.shift() ?? (() => Response.json({ ok: true })))();
  }
  if (method === "GET" && url.startsWith("/api/posts/job-a")) return readAnswer();
  if (url.startsWith("/api/posts")) {
    listReads += 1;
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

async function click(node: FakeNode) {
  await act(async () => {
    void props(node).onClick({ currentTarget: null });
  });
  await settle();
}

async function change(node: FakeNode, value: string) {
  await act(async () => {
    props(node).onChange({ target: { value } });
  });
}

function field(id: string): FakeNode {
  const found = findAll(dialog(), (n) => n.attributes?.id === id)[0];
  if (!found) throw new Error(`no field ${id}`);
  return found;
}

async function openEdit() {
  const button = findAll(container, (n) => n.tagName === "BUTTON" && String(n.attributes?.["aria-label"] ?? "").startsWith('Edit "Morning caption'))[0];
  if (!button) throw new Error("no Edit button");
  await click(button);
}

async function save() {
  const button = findAll(dialog(), (n) => n.tagName === "BUTTON" && n.textContent === "Save changes")[0];
  if (!button) throw new Error("no Save changes button");
  await click(button);
}

function line(): string | null {
  const alert = findAll(dialog(), (n) => n.attributes?.role === "alert")[0];
  return alert ? String(alert.textContent) : null;
}

async function mount() {
  await act(async () => {
    root.render(createElement(ToastProvider, null, createElement(QueueView as (p: NonNullable<Parameters<typeof QueueView>[0]>) => ReturnType<typeof QueueView>, { workspaceId: "ws-1" })));
  });
  await settle();
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  patchAnswers.length = 0;
  patches.length = 0;
  listReads = 0;
  readAnswer = () => Response.json({ postJob: { baseCaption: "Morning caption" }, results: [] });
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

describe("Queue Edit: only what changed, pinned to the version shown", () => {
  it("only the time moved: the time and the version, no caption", async () => {
    await mount();
    await openEdit();
    await change(field("queue-edit-time"), "2099-01-01T11:00");
    await save();
    expect(patches).toEqual([
      { scheduledFor: new Date("2099-01-01T11:00").toISOString(), shownUpdatedAt: SHOWN, workspaceId: "ws-1" },
    ]);
  }, 10_000);

  it("only the caption changed: the caption and the version", async () => {
    await mount();
    await openEdit();
    await change(field("queue-edit-caption"), "Fixed caption");
    await save();
    expect(patches).toEqual([{ baseCaption: "Fixed caption", shownUpdatedAt: SHOWN, workspaceId: "ws-1" }]);
  }, 10_000);

  it("nothing changed: no request", async () => {
    await mount();
    await openEdit();
    await save();
    expect(patches).toEqual([]);
  }, 10_000);

  // R78-E fix round 1: unread, which captions the platforms get is not known,
  // so Save reads the post again first; still unread, nothing is sent.
  it("the dialog's own read failed and fails again at Save: the caption change is refused, nothing sent", async () => {
    readAnswer = () => Response.json({ error: "Something went wrong." }, { status: 500 });
    await mount();
    await openEdit();
    await change(field("queue-edit-caption"), "Fixed caption");
    await save();
    expect(patches).toEqual([]);
    expect(line()).toBe("This post's captions are still loading, so your changes weren't saved. Try again in a moment.");
  }, 10_000);

  it("the dialog's own read failed and answers at Save: the caption goes, the platform captions stay as stored", async () => {
    let reads = 0;
    readAnswer = () => {
      reads += 1;
      return reads === 1
        ? Response.json({ error: "Something went wrong." }, { status: 500 })
        : Response.json({ postJob: { baseCaption: "Morning caption" }, results: [] });
    };
    await mount();
    await openEdit();
    await change(field("queue-edit-caption"), "Fixed caption");
    await save();
    expect(reads).toBe(2);
    expect(patches).toEqual([{ baseCaption: "Fixed caption", shownUpdatedAt: SHOWN, workspaceId: "ws-1" }]);
  }, 10_000);

  it("changed elsewhere since: the dialog says so, Save goes off and the Queue is read again", async () => {
    await mount();
    await openEdit();
    const before = listReads;
    await change(field("queue-edit-time"), "2099-01-01T11:00");
    patchAnswers.push(() => Response.json({ error: "This post changed in the meantime. Try again.", code: "POST_CHANGED" }, { status: 409 }));
    await save();
    expect(line()).toBe("This post changed in the meantime. Copy your text, press Cancel, then open Edit again.");
    expect(listReads).toBeGreaterThan(before);
  }, 10_000);

  it("a second edit of the same card is pinned to the version the first one wrote", async () => {
    await mount();
    await openEdit();
    await change(field("queue-edit-caption"), "Fixed caption");
    patchAnswers.push(() => Response.json({ ok: true, updatedAt: WRITTEN }));
    await save();
    readAnswer = () => Response.json({ postJob: { baseCaption: "Fixed caption" }, results: [] });
    const button = findAll(container, (n) => n.tagName === "BUTTON" && String(n.attributes?.["aria-label"] ?? "").startsWith('Edit "Fixed caption'))[0];
    if (!button) throw new Error("no Edit button after the save");
    await click(button);
    await change(field("queue-edit-time"), "2099-01-01T12:00");
    await save();
    expect(patches[1]).toEqual({ scheduledFor: new Date("2099-01-01T12:00").toISOString(), shownUpdatedAt: WRITTEN, workspaceId: "ws-1" });
  }, 10_000);
});
