import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Review 27 Dec 2026: the Queue showed a set's first photo and a number. Every
 * photo is on the card, and Edit can take one out.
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
let photoIds: string[];
let status: "draft" | "scheduled";
/** What a PATCH answers; null = stored. */
let refusal: Response | null;
let listReads = 0;
/** The answers to the publish request, in order. */
const publishAnswers: Response[] = [];
const patches: Record<string, unknown>[] = [];

const urlOf = (id: string) => `https://b.example/${id}.jpg`;

function post(): PostJobDTO {
  return {
    id: "job-a",
    status,
    createdAt: "2026-11-01T00:00:00.000Z",
    updatedAt: "2026-11-01T00:00:00.000Z",
    scheduledFor: status === "scheduled" ? "2099-01-01T10:00:00.000Z" : null,
    caption: "First post",
    platformCaptions: null,
    results: [],
    media: { url: urlOf(photoIds[0]), mimeType: "image/jpeg" },
    mediaCount: photoIds.length,
    ...(photoIds.length > 1 ? { photos: photoIds.map((id) => ({ id, url: urlOf(id) })) } : {}),
    publish: null,
    createdBy: null,
    approvalState: "none",
  } as PostJobDTO;
}

const fetchMock = vi.fn(async (input: unknown, init?: { method?: string; body?: string }) => {
  const url = String(input);
  const method = init?.method ?? "GET";
  if (method === "PATCH") {
    const body = JSON.parse(init?.body ?? "{}") as Record<string, unknown>;
    patches.push(body);
    if (refusal) return refusal;
    const out = (body.removePhotoIds as string[] | undefined) ?? [];
    photoIds = photoIds.filter((id) => !out.includes(id));
    return Response.json({ ok: true, updatedAt: "2026-11-01T00:00:01.000Z" });
  }
  if (method === "POST" && url.includes("/publish")) return publishAnswers.shift() ?? Response.json({ error: "no answer queued" }, { status: 500 });
  if (method === "GET" && /^\/api\/posts\/[^/?]+(\?|$)/.test(url)) return Response.json({ postJob: { baseCaption: "stored" }, results: [] });
  if (url.startsWith("/api/posts")) {
    listReads += 1;
    return Response.json({
      jobs: [post()],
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

const dialog = () => findAll(container, (n) => n.attributes?.["data-dialog"] === "edit")[0];
/** The photos listed in `where`, by the address each opens. */
const shown = (where: FakeNode) =>
  findAll(where, (n) => n.tagName === "A" && /^Open photo/.test(n.attributes?.["aria-label"] ?? "")).map((n) => n.attributes.href);

function button(where: FakeNode, name: string | RegExp): FakeNode | undefined {
  return findAll(where, (n) => {
    if (n.tagName !== "BUTTON") return false;
    const said = n.attributes?.["aria-label"] ?? String(n.textContent);
    return typeof name === "string" ? said === name : name.test(said);
  })[0];
}

async function press(where: FakeNode, name: string | RegExp) {
  const found = button(where, name);
  if (!found) throw new Error(`no button ${name}`);
  await act(async () => {
    void props(found).onClick({ currentTarget: null });
  });
  await settle();
}

async function mount(ids: string[], as: "draft" | "scheduled" = "scheduled") {
  photoIds = ids;
  status = as;
  await act(async () => {
    root.render(createElement(ToastProvider, null, createElement(QueueView as (p: NonNullable<Parameters<typeof QueueView>[0]>) => ReturnType<typeof QueueView>, { workspaceId: "ws-1" })));
  });
  await settle();
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  patches.length = 0;
  refusal = null;
  listReads = 0;
  publishAnswers.length = 0;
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

describe("Queue: every photo of a post", () => {
  it("shows them all on the card, in order, each opening on its own", async () => {
    await mount(["m1", "m2", "m3"]);
    expect(shown(container)).toEqual(["m1", "m2", "m3"].map(urlOf));
    // Taking one out is Edit's, not a stray press on the card.
    expect(button(container, /^Remove photo/)).toBeUndefined();
  }, 10_000);

  it("a post with one photo has no such list, on the card or in Edit", async () => {
    await mount(["m1"]);
    expect(shown(container)).toEqual([]);
    await press(container, /^Edit "/);
    expect(shown(dialog())).toEqual([]);
  }, 10_000);

  it("Edit takes one out on Save: the card shows the rest and the list is read again", async () => {
    await mount(["m1", "m2", "m3"]);
    await press(container, /^Edit "/);
    await press(dialog(), "Remove photo 1 of 3");
    expect(shown(dialog())).toEqual(["m2", "m3"].map(urlOf));
    expect(String(dialog().textContent)).toContain("1 photo will be taken out when you save.");
    expect(patches).toEqual([]);

    const readsBefore = listReads;
    await press(dialog(), "Save changes");
    expect(patches).toEqual([{ removePhotoIds: ["m1"], shownUpdatedAt: "2026-11-01T00:00:00.000Z", workspaceId: "ws-1" }]);
    expect(dialog()).toBeUndefined();
    expect(shown(container)).toEqual(["m2", "m3"].map(urlOf));
    expect(listReads).toBeGreaterThan(readsBefore);
  }, 10_000);

  it("the last photo has no Remove, and Put back undoes it all before saving", async () => {
    await mount(["m1", "m2"]);
    await press(container, /^Edit "/);
    await press(dialog(), "Remove photo 2 of 2");
    expect(button(dialog(), /^Remove photo/)).toBeUndefined();
    await press(dialog(), "Put back");
    expect(shown(dialog())).toEqual(["m1", "m2"].map(urlOf));
    expect(String(dialog().textContent)).not.toContain("taken out when you save");
  }, 10_000);

  // Review of the fix: the card kept "Photo 3 description" for a photo already taken out.
  it("a draft whose photos were saved but whose time was refused: the list is read again, and the next Save sends no photos", async () => {
    await mount(["m1", "m2", "m3"], "draft");
    await press(container, /^Edit "/);
    await press(dialog(), "Remove photo 3 of 3");
    const time = findAll(dialog(), (n) => n.attributes?.id === "queue-edit-time")[0]!;
    await act(async () => {
      props(time).onChange({ target: { value: "2099-01-01T10:00" } });
    });
    publishAnswers.push(Response.json({ error: "Pick another time." }, { status: 400 }));
    const readsBefore = listReads;
    await press(dialog(), "Save and schedule");
    expect(patches.map((body) => body.removePhotoIds)).toEqual([["m3"]]);
    expect(shown(dialog())).toEqual(["m1", "m2"].map(urlOf));
    expect(String(dialog().textContent)).not.toContain("taken out when you save");
    expect(listReads).toBeGreaterThan(readsBefore);

    publishAnswers.push(Response.json({ ok: true, status: "scheduled", scheduledFor: "2099-01-01T10:00:00.000Z" }));
    await press(dialog(), "Save and schedule");
    expect(patches).toHaveLength(1);
    expect(dialog()).toBeUndefined();
  }, 10_000);

  it("a refused save keeps the choice, so Save can be pressed again", async () => {
    await mount(["m1", "m2", "m3"]);
    await press(container, /^Edit "/);
    await press(dialog(), "Remove photo 3 of 3");
    refusal = Response.json({ error: "Try again shortly." }, { status: 503 });
    await press(dialog(), "Save changes");
    expect(shown(dialog())).toEqual(["m1", "m2"].map(urlOf));
    refusal = null;
    await press(dialog(), "Save changes");
    expect(patches.map((body) => body.removePhotoIds)).toEqual([["m3"], ["m3"]]);
    expect(shown(container)).toEqual(["m1", "m2"].map(urlOf));
  }, 10_000);
});
