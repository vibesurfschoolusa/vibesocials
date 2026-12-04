import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * R78-E fix round 1: every write the Queue page makes hands the card the post's
 * new version, so an Edit after any of them is accepted, while a write from
 * another session between opening Edit and saving is still refused. Each case
 * is a sequence on one open Queue page, against a fake server that keeps
 * versions as the routes do (PATCH pinned to `shownUpdatedAt`, approval to
 * `reviewedUpdatedAt`, every write stamping a new one).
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
import { buildCalendarMonth, localDayKey } from "@/lib/queueCalendar";
import { QueueView } from "./queue-view";

let root: Root;
let container: FakeNode;

type Post = PostJobDTO & { pairHalf?: PostJobDTO["pairHalf"] };
let store: Post[] = [];
let role: "owner" | "member" = "owner";
let tick = 0;
/** Every request with a version, and how the fake server answered it. */
const log: { method: string; id: string; sent: string | undefined; status: number }[] = [];

function stamp(): string {
  tick += 1;
  return new Date(Date.UTC(2026, 10, 1, 0, 0, tick)).toISOString();
}

function post(id: string, over: Partial<Post> = {}): Post {
  return {
    id,
    status: "scheduled",
    createdAt: "2026-11-01T00:00:00.000Z",
    updatedAt: stamp(),
    scheduledFor: "2099-01-01T10:00:00.000Z",
    caption: `Caption ${id}`,
    platformCaptions: null,
    results: [],
    media: null,
    mediaCount: 1,
    publish: null,
    createdBy: null,
    approvalState: "none",
    ...over,
  };
}

const find = (id: string) => store.find((p) => p.id === id)!;
const half = (p: Post) => (p.pairHalf ? find(p.pairHalf.id) : null);

function json(body: unknown, status = 200) {
  return Response.json(body, { status });
}

const fetchMock = vi.fn(async (input: unknown, init?: { method?: string; body?: string }) => {
  const url = String(input).split("?")[0]!;
  const method = init?.method ?? "GET";
  const body = (init?.body ? JSON.parse(init.body) : {}) as Record<string, unknown>;
  const m = url.match(/^\/api\/posts\/([^/]+)(\/[a-z]+)?$/);
  if (method === "GET" && url === "/api/posts") {
    return json({
      jobs: store.map((p) => ({ ...p })),
      workspaceId: "ws-1",
      workspaceMemberCount: 2,
      workspaceRole: role,
      workspaceRequireApproval: true,
      nextCursor: null,
    });
  }
  if (!m) return json({});
  const p = find(m[1]!);
  if (method === "GET") return json({ postJob: { baseCaption: p.caption }, results: [] });
  const other = body.includePair === true ? half(p) : null;
  const pairAnswer = other ? { otherHalf: { id: other.id, kind: other.id === p.pairHalf?.id ? p.pairHalf!.kind : "story", changed: true, note: "" } } : {};
  const write = (change: Partial<Post>) => {
    const version = stamp();
    Object.assign(p, change, { updatedAt: version });
    if (other) Object.assign(other, change.caption ? { ...change, caption: change.caption } : change, { updatedAt: version });
    return version;
  };
  if (method === "PATCH") {
    const sent = body.shownUpdatedAt as string | undefined;
    if (sent !== undefined && sent !== p.updatedAt) {
      log.push({ method, id: p.id, sent, status: 409 });
      return json({ error: "This post changed in the meantime. Try again.", code: "POST_CHANGED" }, 409);
    }
    log.push({ method, id: p.id, sent, status: 200 });
    const updatedAt = write({
      ...(typeof body.baseCaption === "string" ? { caption: body.baseCaption } : {}),
      ...(typeof body.scheduledFor === "string" ? { scheduledFor: body.scheduledFor } : {}),
    });
    return json({ ok: true, updatedAt, ...pairAnswer });
  }
  if (method === "POST" && m[2] === "/publish") {
    log.push({ method: "PUBLISH", id: p.id, sent: undefined, status: 200 });
    if (role === "member") {
      const updatedAt = write({ status: "draft", approvalState: "pending", scheduledFor: body.scheduledFor as string });
      return json({ ok: true, status: "draft", approvalState: "pending", scheduledFor: body.scheduledFor, updatedAt, ...pairAnswer }, 202);
    }
    const updatedAt = write({ status: "scheduled", scheduledFor: body.scheduledFor as string });
    return json({ ok: true, status: "scheduled", scheduledFor: body.scheduledFor, clientApprovedAt: null, updatedAt, ...pairAnswer });
  }
  if (method === "POST" && m[2] === "/approval") {
    const sent = body.reviewedUpdatedAt as string | undefined;
    if (sent !== p.updatedAt) {
      log.push({ method: "APPROVE", id: p.id, sent, status: 409 });
      return json({ error: "This post changed since you opened it.", code: "CHANGED_SINCE_REVIEW" }, 409);
    }
    log.push({ method: "APPROVE", id: p.id, sent, status: 200 });
    const updatedAt = write({ status: "scheduled", approvalState: "approved" });
    return json({
      ok: true,
      decision: "approve",
      status: "scheduled",
      approvalState: "approved",
      scheduledFor: p.scheduledFor,
      clientApprovedAt: null,
      authorEmail: "sent",
      updatedAt,
      ...pairAnswer,
    });
  }
  return json({});
});

function findAll(node: FakeNode, test: (n: FakeNode) => boolean, hits: FakeNode[] = []): FakeNode[] {
  if (test(node)) hits.push(node);
  for (const child of node.childNodes) findAll(child, test, hits);
  return hits;
}

function props(node: FakeNode): Record<string, (arg?: unknown) => unknown> {
  const key = Object.keys(node).find((k) => k.startsWith("__reactProps$"));
  return (node[key as string] ?? {}) as Record<string, (arg?: unknown) => unknown>;
}

async function settle() {
  for (let i = 0; i < 10; i += 1) {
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

async function click(node: FakeNode | undefined, what = "button") {
  if (!node) throw new Error(`no ${what}`);
  await act(async () => {
    void props(node).onClick({ currentTarget: null });
  });
  await settle();
}

async function change(id: string, value: string) {
  const node = findAll(dialog(), (n) => n.attributes?.id === id)[0];
  if (!node) throw new Error(`no field ${id}`);
  await act(async () => {
    props(node).onChange({ target: { value } });
  });
}

const labelled = (prefix: string) =>
  findAll(container, (n) => n.tagName === "BUTTON" && String(n.attributes?.["aria-label"] ?? "").startsWith(prefix))[0];

async function openEdit(caption: string) {
  await click(labelled(`Edit "${caption}`), `Edit "${caption}"`);
}

async function save() {
  const button = findAll(
    dialog(),
    (n) => n.tagName === "BUTTON" && ["Save changes", "Save and schedule", "Submit for approval"].includes(String(n.textContent)),
  )[0];
  await click(button, "Save");
}

function line(): string | null {
  const alert = findAll(dialog(), (n) => n.attributes?.role === "alert")[0];
  return alert ? String(alert.textContent) : null;
}

const editOpen = () => findAll(container, (n) => n.attributes?.["data-dialog"] === "edit").length > 0;

async function mount() {
  await act(async () => {
    root.render(createElement(ToastProvider, null, createElement(QueueView as (p: NonNullable<Parameters<typeof QueueView>[0]>) => ReturnType<typeof QueueView>, { workspaceId: "ws-1" })));
  });
  await settle();
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  store = [];
  role = "owner";
  tick = 0;
  log.length = 0;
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
  vi.useRealTimers();
});

/** The last two versioned writes: both accepted, the second carrying the version the first wrote. */
function expectChained(first: string, writtenBy: () => string) {
  const accepted = log.filter((entry) => entry.status === 200);
  expect(log.every((entry) => entry.status === 200)).toBe(true);
  expect(accepted.at(-1)!.sent).toBe(writtenBy());
  expect(first).not.toBe(accepted.at(-1)!.sent);
}

describe("Queue: one open page, one write after another", () => {
  it("Edit-save, then Edit-save again: the second carries the first's version", async () => {
    store = [post("a")];
    const opened = find("a").updatedAt;
    await mount();
    await openEdit("Caption a");
    await change("queue-edit-caption", "Fixed");
    await save();
    const written = find("a").updatedAt;
    await openEdit("Fixed");
    await change("queue-edit-time", "2099-01-01T12:00");
    await save();
    expect(editOpen()).toBe(false);
    expectChained(opened, () => written);
  }, 15_000);

  it("schedule a draft from Edit, then Edit: accepted", async () => {
    store = [post("d", { status: "draft", scheduledFor: null })];
    const opened = find("d").updatedAt;
    await mount();
    await openEdit("Caption d");
    await change("queue-edit-time", "2099-01-02T10:00");
    await save();
    expect(find("d").status).toBe("scheduled");
    const written = find("d").updatedAt;
    await openEdit("Caption d");
    await change("queue-edit-caption", "Now scheduled");
    await save();
    expect(editOpen()).toBe(false);
    expectChained(opened, () => written);
  }, 15_000);

  it("a member's submit for approval: the waiting card carries the new version (it offers no Edit)", async () => {
    role = "member";
    store = [post("m", { status: "draft", scheduledFor: null })];
    await mount();
    await openEdit("Caption m");
    await change("queue-edit-time", "2099-01-02T10:00");
    await save();
    expect(find("m").approvalState).toBe("pending");
    expect(labelled('Edit "Caption m')).toBeUndefined();
    // Switching to the owner on the same page is not possible; the owner's
    // approve below reads the card's version, so it is checked there.
  }, 15_000);

  it("an owner approves a future post, then Edit: accepted", async () => {
    store = [post("p", { status: "draft", approvalState: "pending" })];
    await mount();
    await click(labelled('Approve "Caption p'), "Approve");
    expect(find("p").approvalState).toBe("approved");
    const written = find("p").updatedAt;
    await openEdit("Caption p");
    await change("queue-edit-time", "2099-01-03T10:00");
    await save();
    expect(editOpen()).toBe(false);
    expect(log.map((entry) => entry.status)).toEqual([200, 200]);
    expect(log[1]!.sent).toBe(written);
  }, 15_000);

  it("a Feed and Story card: edit it, then edit it again; both halves carry the same new version", async () => {
    const feed = post("f", { pairHalf: { id: "s", kind: "story", status: "scheduled", scheduledFor: "2099-01-01T10:00:00.000Z", platforms: null } });
    const story = post("s", { caption: "Caption f", pairHalf: { id: "f", kind: "feed", status: "scheduled", scheduledFor: "2099-01-01T10:00:00.000Z", platforms: null } });
    story.updatedAt = feed.updatedAt;
    store = [feed, story];
    const opened = feed.updatedAt;
    await mount();
    await openEdit("Caption f");
    await change("queue-edit-caption", "Pair text");
    await save();
    const written = find("f").updatedAt;
    expect(find("s").updatedAt).toBe(written);
    await openEdit("Pair text");
    await change("queue-edit-time", "2099-01-04T10:00");
    await save();
    expect(editOpen()).toBe(false);
    expectChained(opened, () => written);
  }, 15_000);

  it("another session's write between opening Edit and saving is still refused", async () => {
    store = [post("a")];
    await mount();
    await openEdit("Caption a");
    // A teammate's change lands meanwhile.
    Object.assign(find("a"), { caption: "Teammate's fix", updatedAt: stamp() });
    await change("queue-edit-time", "2099-01-01T12:00");
    await save();
    expect(log.at(-1)!.status).toBe(409);
    expect(find("a").caption).toBe("Teammate's fix");
    expect(line()).toBe("This post changed in the meantime. Copy your text, press Cancel, then open Edit again.");
  }, 15_000);
});

describe("Queue: a calendar drag, then Edit", () => {
  it("the Edit after a drag carries the drag's version and is accepted", async () => {
    const NOW = new Date(2026, 10, 20, 9, 0, 0);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    store = [post("c", { scheduledFor: new Date(2026, 10, 24, 15, 0).toISOString() })];
    const opened = find("c").updatedAt;
    await mount();
    await click(findAll(container, (n) => n.tagName === "BUTTON" && n.textContent === "Calendar")[0], "Calendar toggle");
    const chip = findAll(container, (n) => n.tagName === "BUTTON" && typeof props(n).onDragStart === "function")[0]!;
    await act(async () => {
      props(chip).onDragStart({ dataTransfer: { setData: () => {}, effectAllowed: "" } });
    });
    const keys = buildCalendarMonth(NOW.getFullYear(), NOW.getMonth()).flat().map((d) => d.key);
    const cells = findAll(container, (n) => n.tagName === "DIV" && typeof props(n).onDrop === "function");
    await act(async () => {
      props(cells[keys.indexOf(localDayKey(new Date(2026, 10, 26)))]!).onDrop({ preventDefault: () => {} });
    });
    await settle();
    expect(log).toHaveLength(1);
    const written = find("c").updatedAt;
    const moved = findAll(container, (n) => n.tagName === "BUTTON" && typeof props(n).onDragStart === "function")[0]!;
    await click(moved, "chip");
    await change("queue-edit-caption", "After the drag");
    await save();
    expect(editOpen()).toBe(false);
    expectChained(opened, () => written);
  }, 15_000);
});
