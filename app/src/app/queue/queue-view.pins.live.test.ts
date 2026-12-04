import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * R79-P: one rule for the whole Queue page. A write from a card carries the
 * version that card shows, and the server refuses it (409 POST_CHANGED,
 * nothing written) when the post changed since. A card takes a new version
 * only from the answer of a write that was itself pinned. Each case is a
 * sequence on one open Queue page against a fake server that keeps versions
 * as the routes do.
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
vi.mock("@/lib/focusAfter", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/focusAfter")>()),
  focusAfterPress: () => () => {},
}));
// Dialogs drawn in place (no portal). A confirm dialog is a box with its confirm button.
vi.mock("@/components/ui/dialog", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/ui/dialog")>();
  const { createElement: h } = await import("react");
  return {
    ...actual,
    Dialog: ({ open, children }: { open: boolean; children: ReactNode }): ReactNode => (open ? h("div", { "data-dialog": "edit" }, children) : null),
    DialogTitle: ({ children }: { children: ReactNode }): ReactNode => h("h2", null, children),
    ConfirmDialog: ({
      open,
      title,
      confirmText,
      onConfirm,
      onOpenChange,
    }: {
      open: boolean;
      title: string;
      confirmText?: string;
      onConfirm: () => Promise<void> | void;
      onOpenChange: (open: boolean) => void;
    }): ReactNode =>
      open
        ? h(
            "div",
            { "data-confirm": title },
            h(
              "button",
              {
                "data-confirm-button": "yes",
                onClick: async () => {
                  try {
                    await onConfirm();
                    onOpenChange(false);
                  } catch {
                    // A refusal it showed keeps the dialog open.
                  }
                },
              },
              confirmText ?? "Confirm",
            ),
          )
        : null,
  };
});

import { makeDocument, type FakeNode } from "@/components/shell/fakeDom.testkit";
import { ToastProvider } from "@/components/ui/toast";
import type { PostJobDTO } from "@/lib/postsDto";
import { buildCalendarMonth, localDayKey } from "@/lib/queueCalendar";
import { SIGNED_OUT_ERROR } from "@/lib/signedOutMessage";
import { QueueView, ReviewLinkPanel } from "./queue-view";

let root: Root;
let container: FakeNode;

type Post = PostJobDTO & { clientNote?: string | null };
let store: Post[] = [];
let tick = 0;
let listReads = 0;
/** The dialog's own read of one post: null answers it as the route does. */
let readAnswer: (() => Response | Promise<Response>) | null = null;
/** Every write, with the version it carried and how the fake server answered it. */
const log: { kind: string; id: string; sent: string | undefined; status: number }[] = [];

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

const find = (id: string) => store.find((p) => p.id === id);
const json = (body: unknown, status = 200) => Response.json(body, { status });
const CHANGED = { error: "This post changed in the meantime. Try again.", code: "POST_CHANGED" };

/** A teammate's (or a client's) write from another session: the post gets a new version. */
function elsewhere(id: string, change: Partial<Post>) {
  Object.assign(find(id)!, change, { updatedAt: stamp() });
}

const fetchMock = vi.fn(async (input: unknown, init?: { method?: string; body?: string }) => {
  const url = String(input).split("?")[0]!;
  const method = init?.method ?? "GET";
  const body = (init?.body ? JSON.parse(init.body) : {}) as Record<string, unknown>;
  if (url === "/api/workspaces/review-link") return json({ link: null });
  if (method === "GET" && url === "/api/posts") {
    listReads += 1;
    return json({
      jobs: store.filter((p) => p.status === "draft" || p.status === "scheduled").map((p) => ({ ...p })),
      workspaceId: "ws-1",
      workspaceMemberCount: 2,
      workspaceRole: "owner",
      workspaceRequireApproval: false,
      nextCursor: null,
    });
  }
  const m = url.match(/^\/api\/posts\/([^/]+)(\/[a-z-]+)?$/);
  if (!m) return json({});
  const p = find(m[1]!);
  if (method === "GET") {
    if (readAnswer) return readAnswer();
    return p ? json({ postJob: { baseCaption: p.caption }, results: [] }) : json({ error: "This post no longer exists." }, 404);
  }
  if (!p) return json({ error: "This post no longer exists." }, 404);
  const kind = method === "PATCH" ? "PATCH" : method === "DELETE" ? "DELETE" : m[2]!.slice(1).toUpperCase();
  const sent = body.shownUpdatedAt as string | undefined;
  if (sent !== undefined && sent !== p.updatedAt) {
    log.push({ kind, id: p.id, sent, status: 409 });
    return json(CHANGED, 409);
  }
  log.push({ kind, id: p.id, sent, status: 200 });
  const other = body.includePair === true && p.pairHalf ? find(p.pairHalf.id) ?? null : null;
  const pairAnswer = other ? { otherHalf: { id: other.id, kind: p.pairHalf!.kind, changed: true, note: "" } } : {};
  const both = other ? [p, other] : [p];
  const write = (change: Partial<Post>) => {
    const version = stamp();
    for (const row of both) Object.assign(row, change, { updatedAt: version });
    // As the routes: a version comes back only from a pinned write.
    return sent !== undefined ? { updatedAt: version } : {};
  };
  if (kind === "PATCH") {
    const version = write({
      ...(typeof body.baseCaption === "string" ? { caption: body.baseCaption } : {}),
      ...(typeof body.scheduledFor === "string" ? { scheduledFor: body.scheduledFor } : {}),
    });
    return json({ ok: true, ...version, ...pairAnswer });
  }
  if (kind === "PUBLISH") {
    if (typeof body.scheduledFor === "string") {
      const version = write({ status: "scheduled", scheduledFor: body.scheduledFor, clientNote: null });
      return json({ ok: true, status: "scheduled", scheduledFor: body.scheduledFor, clientApprovedAt: null, ...version, ...pairAnswer });
    }
    write({ status: "in_progress", clientNote: null });
    return json({ ok: true, status: "in_progress", ...pairAnswer }, 202);
  }
  if (kind === "DELETE") {
    store = store.filter((row) => !both.includes(row));
    return json({ ok: true, ...pairAnswer });
  }
  if (kind === "CANCEL") {
    write({ status: "cancelled" });
    return json({ ok: true, status: "cancelled", ...pairAnswer });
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
  for (let i = 0; i < 12; i += 1) {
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

const labelled = (label: string) =>
  findAll(container, (n) => n.tagName === "BUTTON" && String(n.attributes?.["aria-label"] ?? "").startsWith(label))[0];

async function confirm() {
  await click(findAll(container, (n) => n.attributes?.["data-confirm-button"] === "yes")[0], "confirm");
}

async function save() {
  const button = findAll(
    dialog(),
    (n) => n.tagName === "BUTTON" && ["Save changes", "Save and schedule", "Submit for approval"].includes(String(n.textContent)),
  )[0];
  await click(button, "Save");
}

function saveButton(): FakeNode {
  return findAll(dialog(), (n) => n.tagName === "BUTTON" && ["Save changes", "Save and schedule"].includes(String(n.textContent)))[0]!;
}

function line(): string | null {
  const alert = findAll(dialog(), (n) => n.attributes?.role === "alert")[0];
  return alert ? String(alert.textContent) : null;
}

const editOpen = () => findAll(container, (n) => n.attributes?.["data-dialog"] === "edit").length > 0;

async function mount() {
  await act(async () => {
    root.render(
      createElement(
        ToastProvider,
        null,
        createElement(QueueView as (p: NonNullable<Parameters<typeof QueueView>[0]>) => ReturnType<typeof QueueView>, { workspaceId: "ws-1" }),
      ),
    );
  });
  await settle();
}

function chips(): FakeNode[] {
  return findAll(container, (n) => n.tagName === "BUTTON" && typeof props(n).onDragStart === "function");
}

/** Drag the first chip on the calendar to `day`. */
async function drag(day: Date) {
  const chip = chips()[0]!;
  await act(async () => {
    props(chip).onDragStart({ dataTransfer: { setData: () => {}, effectAllowed: "" } });
  });
  const keys = buildCalendarMonth(NOW.getFullYear(), NOW.getMonth()).flat().map((d) => d.key);
  const cells = findAll(container, (n) => n.tagName === "DIV" && typeof props(n).onDrop === "function");
  await act(async () => {
    props(cells[keys.indexOf(localDayKey(day))]!).onDrop({ preventDefault: () => {} });
  });
  await settle();
}

async function showCalendar() {
  await click(findAll(container, (n) => n.tagName === "BUTTON" && n.textContent === "Calendar")[0], "Calendar toggle");
}

const NOW = new Date(2026, 10, 20, 9, 0, 0);
const ON_24 = new Date(2026, 10, 24, 15, 0).toISOString();

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  store = [];
  tick = 0;
  listReads = 0;
  readAnswer = null;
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

const pageText = () => String(container.textContent);

describe("a calendar drag carries the card's version", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
  });

  it("B fixes the caption, A drags: refused, the chip stays, the Queue reads again; A's Edit then shows B's text", async () => {
    store = [post("c", { scheduledFor: ON_24 })];
    await mount();
    await showCalendar();
    elsewhere("c", { caption: "B's fix" });
    const reads = listReads;
    await drag(new Date(2026, 10, 26));
    expect(log).toEqual([expect.objectContaining({ kind: "PATCH", status: 409 })]);
    expect(find("c")!.scheduledFor).toBe(ON_24);
    expect(listReads).toBeGreaterThan(reads);
    expect(pageText()).toContain("This post changed in the meantime. Try again.");
    // The reloaded card has B's text and version: A's Edit is accepted and keeps B's fix.
    await click(chips()[0], "chip");
    await change("queue-edit-time", "2099-01-01T12:00");
    await save();
    expect(editOpen()).toBe(false);
    expect(log.at(-1)).toMatchObject({ kind: "PATCH", status: 200 });
    expect(find("c")!.caption).toBe("B's fix");
  }, 20_000);

  it("A's own drag, then A's Edit: no false alarm", async () => {
    store = [post("c", { scheduledFor: ON_24 })];
    const shown = find("c")!.updatedAt;
    await mount();
    await showCalendar();
    await drag(new Date(2026, 10, 26));
    expect(log).toEqual([{ kind: "PATCH", id: "c", sent: shown, status: 200 }]);
    await click(chips()[0], "chip");
    await change("queue-edit-caption", "After the drag");
    await save();
    expect(editOpen()).toBe(false);
    expect(log.map((entry) => entry.status)).toEqual([200, 200]);
  }, 20_000);
});

describe("Edit's schedule-a-draft step carries the card's version", () => {
  it("B edits the draft, A schedules it with only a time: refused, nothing scheduled", async () => {
    store = [post("d", { status: "draft", scheduledFor: null })];
    await mount();
    await click(labelled('Edit "Caption d'), "Edit");
    elsewhere("d", { caption: "B's draft" });
    await change("queue-edit-time", "2099-01-02T10:00");
    await save();
    expect(log).toEqual([expect.objectContaining({ kind: "PUBLISH", status: 409 })]);
    expect(find("d")!.status).toBe("draft");
    expect(line()).toBe("This post changed in the meantime. Copy your text, press Cancel, then open Edit again.");
  }, 15_000);

  it("nothing changed elsewhere: scheduled, and the card is editable again with the new version", async () => {
    store = [post("d", { status: "draft", scheduledFor: null })];
    await mount();
    await click(labelled('Edit "Caption d'), "Edit");
    await change("queue-edit-time", "2099-01-02T10:00");
    await save();
    expect(find("d")!.status).toBe("scheduled");
    const written = find("d")!.updatedAt;
    await click(labelled('Edit "Caption d'), "Edit");
    await change("queue-edit-caption", "Now scheduled");
    await save();
    expect(editOpen()).toBe(false);
    expect(log.map((entry) => [entry.kind, entry.status])).toEqual([
      ["PUBLISH", 200],
      ["PATCH", 200],
    ]);
    expect(log[1]!.sent).toBe(written);
  }, 15_000);

  it("a caption change and a time: the publish carries the version the PATCH wrote", async () => {
    store = [post("d", { status: "draft", scheduledFor: null })];
    await mount();
    await click(labelled('Edit "Caption d'), "Edit");
    await change("queue-edit-caption", "New text");
    await change("queue-edit-time", "2099-01-02T10:00");
    await save();
    expect(log.map((entry) => [entry.kind, entry.status])).toEqual([
      ["PATCH", 200],
      ["PUBLISH", 200],
    ]);
    expect(find("d")!.status).toBe("scheduled");
  }, 15_000);
});

describe("Publish now carries the card's version", () => {
  it("the client asks for a change, then Publish now from the stale card: refused, nothing sent, the note kept", async () => {
    store = [post("a")];
    await mount();
    // On /v the client asks for a change: the post becomes a draft with their note.
    elsewhere("a", { status: "draft", clientNote: "Wrong date, please fix" });
    await click(labelled('Publish "Caption a'), "Publish now");
    await confirm();
    expect(log).toEqual([expect.objectContaining({ kind: "PUBLISH", status: 409 })]);
    expect(find("a")).toMatchObject({ status: "draft", clientNote: "Wrong date, please fix" });
    expect(pageText()).toContain("This post changed in the meantime. Try again.");
  }, 15_000);

  it("nothing changed: it goes out", async () => {
    store = [post("a")];
    await mount();
    await click(labelled('Publish "Caption a'), "Publish now");
    await confirm();
    expect(find("a")!.status).toBe("in_progress");
  }, 15_000);
});

describe("Delete carries the card's version", () => {
  it("a teammate rewrites the draft, then Delete from the stale card: refused, the draft kept", async () => {
    store = [post("d", { status: "draft", scheduledFor: null })];
    await mount();
    elsewhere("d", { caption: "Rewritten by a teammate" });
    await click(labelled('Delete "Caption d'), "Delete");
    await confirm();
    expect(log).toEqual([expect.objectContaining({ kind: "DELETE", status: 409 })]);
    expect(find("d")!.caption).toBe("Rewritten by a teammate");
  }, 15_000);

  it("nothing changed: deleted", async () => {
    store = [post("d", { status: "draft", scheduledFor: null })];
    await mount();
    await click(labelled('Delete "Caption d'), "Delete");
    await confirm();
    expect(find("d")).toBeUndefined();
  }, 15_000);
});

describe("Cancel carries the card's version", () => {
  it("a teammate moves the post, then Cancel from the stale card: refused, the post stays scheduled", async () => {
    store = [post("a")];
    await mount();
    elsewhere("a", { scheduledFor: "2099-02-01T10:00:00.000Z" });
    await click(labelled('Cancel "Caption a'), "Cancel");
    await confirm();
    expect(log).toEqual([expect.objectContaining({ kind: "CANCEL", status: 409 })]);
    expect(find("a")!.status).toBe("scheduled");
  }, 15_000);
});

describe("no version laundering", () => {
  it("every write from a card carries the version that card shows", async () => {
    store = [post("a"), post("d", { status: "draft", scheduledFor: null }), post("e", { status: "draft", scheduledFor: null })];
    const shown = Object.fromEntries(store.map((p) => [p.id, p.updatedAt]));
    await mount();
    await click(labelled('Delete "Caption d'), "Delete");
    await confirm();
    await click(labelled('Publish "Caption e'), "Publish now");
    await confirm();
    await click(labelled('Cancel "Caption a'), "Cancel");
    await confirm();
    expect(log).toEqual([
      { kind: "DELETE", id: "d", sent: shown.d, status: 200 },
      { kind: "PUBLISH", id: "e", sent: shown.e, status: 200 },
      { kind: "CANCEL", id: "a", sent: shown.a, status: 200 },
    ]);
  }, 15_000);

  it("after a refused write the card keeps the version it had: a following Edit is refused too, nothing written", async () => {
    store = [post("d", { status: "draft", scheduledFor: null })];
    const shown = find("d")!.updatedAt;
    await mount();
    await click(labelled('Edit "Caption d'), "Edit");
    elsewhere("d", { caption: "B's draft" });
    await change("queue-edit-time", "2099-01-02T10:00");
    await save();
    // The dialog's Save is off; the Queue is read again behind it.
    expect(props(saveButton()).disabled).toBeTruthy();
    expect(log.map((entry) => entry.sent)).toEqual([shown]);
    expect(find("d")!.caption).toBe("B's draft");
  }, 15_000);
});

describe("a Feed and Story pair", () => {
  function pair(status: "scheduled" | "draft") {
    const at = status === "scheduled" ? ON_24 : null;
    const feed = post("f", { status, scheduledFor: at, pairHalf: { id: "s", kind: "story", status, scheduledFor: at, platforms: null } });
    const story = post("s", {
      status,
      scheduledFor: at,
      caption: "Caption f",
      pairHalf: { id: "f", kind: "feed", status, scheduledFor: at, platforms: null },
    });
    return [feed, story];
  }

  it("Publish now on the folded card after the feed post changed: refused, neither half goes", async () => {
    store = pair("scheduled");
    await mount();
    elsewhere("f", { caption: "Fixed feed" });
    await click(labelled('Publish "Caption f'), "Publish now");
    await confirm();
    expect(log).toEqual([expect.objectContaining({ kind: "PUBLISH", id: "f", status: 409 })]);
    expect(find("s")!.status).toBe("scheduled");
  }, 15_000);

  it("Delete on the folded draft card: carries the feed post's version; both halves go", async () => {
    store = pair("draft");
    const shown = find("f")!.updatedAt;
    await mount();
    await click(labelled('Delete "Caption f'), "Delete");
    await confirm();
    expect(log).toEqual([{ kind: "DELETE", id: "f", sent: shown, status: 200 }]);
    expect(store).toEqual([]);
  }, 15_000);

  it("a Story on its own card (its feed post went out): Delete carries the Story's version and is refused after a change", async () => {
    store = [post("s", { status: "draft", scheduledFor: null, caption: "Caption s" })];
    await mount();
    elsewhere("s", { caption: "Changed story" });
    await click(labelled('Delete "Caption s'), "Delete");
    await confirm();
    expect(log).toEqual([expect.objectContaining({ kind: "DELETE", id: "s", status: 409 })]);
    expect(find("s")).toBeDefined();
  }, 15_000);

  it("a drag of the folded card after the Story changed alone: the feed post's version is current, so the pair moves", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    store = pair("scheduled");
    await mount();
    await showCalendar();
    await drag(new Date(2026, 10, 26));
    expect(log).toEqual([expect.objectContaining({ kind: "PATCH", id: "f", status: 200 })]);
    expect(find("s")!.scheduledFor).toBe(find("f")!.scheduledFor);
    // The card took the pinned answer's version: Edit after the drag is accepted.
    await click(chips()[0], "chip");
    await change("queue-edit-caption", "After the drag");
    await save();
    expect(log.at(-1)).toMatchObject({ kind: "PATCH", status: 200 });
  }, 20_000);
});

describe("the Edit dialog's own read", () => {
  it("404 (the draft was deleted): says so, Save off, and the Queue reads again", async () => {
    store = [post("d", { status: "draft", scheduledFor: null })];
    await mount();
    readAnswer = () => json({ error: "This post no longer exists." }, 404);
    const reads = listReads;
    await click(labelled('Edit "Caption d'), "Edit");
    expect(line()).toBe("This post no longer exists. Copy your text if you want to keep it, then press Cancel.");
    expect(props(saveButton()).disabled).toBeTruthy();
    expect(listReads).toBeGreaterThan(reads);
  }, 15_000);

  it("409 (another tab switched workspace): the workspace sentence, Save off, no reload", async () => {
    store = [post("d", { status: "draft", scheduledFor: null })];
    await mount();
    const sentence = "You switched workspace in another tab. Reload this page to see that workspace.";
    readAnswer = () => json({ error: sentence, code: "WORKSPACE_CHANGED" }, 409);
    const reads = listReads;
    await click(labelled('Edit "Caption d'), "Edit");
    expect(line()).toBe(`${sentence} Copy your text if you want to keep it, then press Cancel.`);
    expect(props(saveButton()).disabled).toBeTruthy();
    expect(listReads).toBe(reads);
  }, 15_000);

  it("401 (signed out): the sign-in sentence, never \"still loading\"", async () => {
    store = [post("d", { status: "draft", scheduledFor: null })];
    await mount();
    readAnswer = () => json({ error: SIGNED_OUT_ERROR }, 401);
    await click(labelled('Edit "Caption d'), "Edit");
    expect(line()).toBe(SIGNED_OUT_ERROR);
    await change("queue-edit-caption", "Typed while signed out");
    await save();
    expect(line()).toBe(SIGNED_OUT_ERROR);
    expect(log).toEqual([]);
  }, 15_000);

  it("no answer yet: a caption change still says the captions are loading (Save stays on)", async () => {
    store = [post("d", { status: "draft", scheduledFor: null })];
    await mount();
    readAnswer = () => Promise.reject(new TypeError("Failed to fetch"));
    await click(labelled('Edit "Caption d'), "Edit");
    expect(line()).toBeNull();
    await change("queue-edit-caption", "Typed");
    await save();
    expect(line()).toBe("This post's captions are still loading, so your changes weren't saved. Try again in a moment.");
    expect(props(saveButton()).disabled).toBeFalsy();
    expect(log).toEqual([]);
  }, 15_000);
});

describe("the review link panel acts only on the link it shows", () => {
  type Link = { id: string; url: string; createdAt: string; lastUsedAt: null };
  let live: Link | null = null;
  const sentBodies: Record<string, unknown>[] = [];
  let nextId = 0;
  const makeLink = (): Link => {
    nextId += 1;
    return { id: `link-${nextId}`, url: `https://app.example/v/${nextId}`, createdAt: "2026-12-01T10:00:00.000Z", lastUsedAt: null };
  };

  const linkServer = vi.fn(async (input: unknown, init?: { method?: string; body?: string }) => {
    const method = init?.method ?? "GET";
    const body = (init?.body ? JSON.parse(init.body) : {}) as Record<string, unknown>;
    if (method === "GET") return json({ link: live });
    sentBodies.push({ method, ...body });
    const replaced = { error: "A newer link is live.", code: "LINK_REPLACED" };
    if (method === "POST") {
      if ("replacesId" in body && live && live.id !== body.replacesId) return json(replaced, 409);
      live = makeLink();
      return json({ link: live });
    }
    if (typeof body.id === "string" && live && live.id !== body.id) return json(replaced, 409);
    live = null;
    return json({ ok: true });
  });

  beforeEach(() => {
    live = null;
    nextId = 0;
    sentBodies.length = 0;
    vi.stubGlobal("fetch", linkServer);
  });

  async function mountPanel() {
    await act(async () => {
      root.render(createElement(ToastProvider, null, createElement(ReviewLinkPanel, { workspaceId: "ws-1" })));
    });
    await settle();
  }
  const button = (text: string) => findAll(container, (n) => n.tagName === "BUTTON" && String(n.textContent).includes(text))[0];
  const shownUrl = () => {
    const input = findAll(container, (n) => n.attributes?.["aria-label"] === "Client review link")[0];
    return input ? (props(input) as unknown as { value?: string }).value : undefined;
  };

  it("an old panel showing no link: Create does not revoke the co-owner's newer link; the panel shows it", async () => {
    await mountPanel();
    live = makeLink(); // a co-owner made one meanwhile
    const theirs = live;
    await click(button("Create link"), "Create link");
    expect(sentBodies).toEqual([{ method: "POST", workspaceId: "ws-1", replacesId: null }]);
    expect(live).toBe(theirs);
    expect(shownUrl()).toBe(theirs.url);
  }, 15_000);

  it("an old panel's Replace does not revoke a newer link", async () => {
    live = makeLink();
    await mountPanel();
    live = makeLink(); // replaced elsewhere
    const theirs = live;
    await click(button("Replace"), "Replace");
    await confirm();
    expect(sentBodies).toEqual([{ method: "POST", workspaceId: "ws-1", replacesId: "link-1" }]);
    expect(live).toBe(theirs);
    expect(shownUrl()).toBe(theirs.url);
  }, 15_000);

  it("Turn off sends the shown link's id; an old panel's Turn off leaves the newer link on", async () => {
    live = makeLink();
    await mountPanel();
    live = makeLink();
    const theirs = live;
    await click(button("Turn off"), "Turn off");
    await confirm();
    expect(sentBodies).toEqual([{ method: "DELETE", workspaceId: "ws-1", id: "link-1" }]);
    expect(live).toBe(theirs);
    expect(shownUrl()).toBe(theirs.url);
  }, 15_000);

  it("one owner: Create, Replace and Turn off work as before", async () => {
    await mountPanel();
    await click(button("Create link"), "Create link");
    expect(live?.id).toBe("link-1");
    await click(button("Replace"), "Replace");
    await confirm();
    expect(live?.id).toBe("link-2");
    expect(shownUrl()).toBe(live?.url);
    await click(button("Turn off"), "Turn off");
    await confirm();
    expect(live).toBeNull();
    expect(button("Create link")).toBeDefined();
  }, 15_000);
});
