import { beforeEach, describe, expect, it, vi } from "vitest";

import { makeWorkspaceContext } from "../../__test-helpers__/workspaceContextMock";

/** The rows really kept here, so each test says what the list holds after a request. */
type Row = {
  id: string;
  workspaceId: string;
  firstName: string;
  askedById: string;
  askedAt: Date;
  remindedAt: Date | null;
  closedAt: Date | null;
  locationName: string | null;
};

const m = vi.hoisted(() => ({ rows: [] as unknown[], context: vi.fn(), limit: vi.fn(), connection: vi.fn() }));
const rows = () => m.rows as Row[];
const fits = (row: Row, where: Record<string, unknown>) =>
  Object.entries(where).every(([key, value]) => row[key as keyof Row] === value);

vi.mock("@/lib/db", () => ({
  prisma: {
    socialConnection: { findFirst: m.connection },
    reviewAsk: {
      create: async ({ data }: { data: Partial<Row> }) => {
        const row = { id: `ask-${m.rows.length + 1}`, askedAt: new Date(), remindedAt: null, closedAt: null, locationName: null, ...data } as Row;
        m.rows.push(row);
        return row;
      },
      updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Partial<Row> }) => {
        const hits = rows().filter((row) => fits(row, where));
        hits.forEach((row) => Object.assign(row, data));
        return { count: hits.length };
      },
      findFirst: async ({ where }: { where: Record<string, unknown> }) => rows().find((row) => fits(row, where)) ?? null,
      deleteMany: async ({ where }: { where: Record<string, unknown> }) => {
        const before = m.rows.length;
        m.rows = rows().filter((row) => !fits(row, where));
        return { count: before - m.rows.length };
      },
    },
  },
}));
vi.mock("@/lib/workspace", () => ({ getWorkspaceContext: m.context }));
vi.mock("@/lib/rateLimit", () => ({ checkRateLimit: m.limit }));

import { WORKSPACE_CHANGED_CODE } from "@/lib/workspaceChanged";

import { DELETE, PATCH } from "./[askId]/route";
import { POST } from "./route";

const request = (method: string, body: unknown) =>
  new Request("http://localhost/api/reviews/ask", { method, body: typeof body === "string" ? body : JSON.stringify(body) });
const params = (askId: string) => ({ params: Promise.resolve({ askId }) });
const post = (body: unknown) => POST(request("POST", body));
const patch = (id: string, body: unknown) => PATCH(request("PATCH", body), params(id));
const remove = (id: string, body: unknown) => DELETE(request("DELETE", body), params(id));

function row(id: string, over: Partial<Row> = {}): Row {
  return {
    id,
    workspaceId: "ws-1",
    firstName: "Maria",
    askedById: "user-9",
    askedAt: new Date("2026-12-20T00:00:00Z"),
    remindedAt: null,
    closedAt: null,
    locationName: null,
    ...over,
  };
}

const SAVED = "accounts/1/locations/1";
const OTHER = "accounts/1/locations/2";
const NOT_THERE = { error: "That name is no longer on the list." };
const PAUSED = makeWorkspaceContext({ pausedAt: new Date("2026-12-01"), pausedReason: "Spam" });

beforeEach(() => {
  m.rows = [];
  m.context.mockReset().mockResolvedValue(makeWorkspaceContext());
  m.limit.mockReset().mockResolvedValue({ allowed: true });
  m.connection.mockReset().mockResolvedValue({ metadata: { locationName: SAVED } });
});

describe("POST /api/reviews/ask", () => {
  it.each(["owner", "member"] as const)("an %s puts a cleaned first name on the list; the answer never says who asked", async (role) => {
    m.context.mockResolvedValue(makeWorkspaceContext({ role }));
    const response = await post({ workspaceId: "ws-1", firstName: "  Maria " });
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({
      ask: { id: "ask-1", firstName: "Maria", askedAt: expect.any(String), remindedAt: null, closedAt: null, locationName: null },
    });
    expect(rows()).toMatchObject([{ workspaceId: "ws-1", firstName: "Maria", askedById: "user-1" }]);
  });

  it("the same name twice is two customers", async () => {
    await post({ workspaceId: "ws-1", firstName: "Maria" });
    await post({ workspaceId: "ws-1", firstName: "Maria" });
    expect(rows()).toHaveLength(2);
  });

  it.each([
    ["an owner, another location", "owner", SAVED, OTHER, OTHER],
    ["an owner, the saved store code", "owner", "STORE-7", "STORE-7", "STORE-7"],
    ["an owner, the store code saved when the page was drawn", "owner", SAVED, "STORE-7", "STORE-7"],
    ["an owner, something that is no location", "owner", SAVED, "../x", null],
    ["a location with a path behind it", "owner", SAVED, `${OTHER}/reviews/1`, null],
    ["not text", "owner", SAVED, { a: 1 }, null],
    ["a member, the saved one", "member", SAVED, SAVED, SAVED],
    ["a member, another", "member", SAVED, OTHER, null],
    ["a member, nothing saved", "member", null, OTHER, null],
  ] as const)("which location, never a refusal: %s", async (_label, role, saved, locationName, kept) => {
    m.context.mockResolvedValue(makeWorkspaceContext({ role }));
    m.connection.mockResolvedValue({ metadata: { locationName: saved } });
    const response = await post({ workspaceId: "ws-1", firstName: "Maria", locationName });
    expect(response.status).toBe(201);
    expect((await response.json()).ask.locationName).toBe(kept);
    expect(rows()[0].locationName).toBe(kept);
    expect(m.connection.mock.calls[0]?.[0].where ?? { workspaceId: "ws-1" }).toMatchObject({ workspaceId: "ws-1" });
  });

  it("refuses a name the page would refuse, and keeps nothing", async () => {
    const response = await post({ workspaceId: "ws-1", firstName: "maria@example.com" });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: "Type only a first name. Phone numbers and email addresses aren't kept.",
    });
    expect((await post({ workspaceId: "ws-1" })).status).toBe(400);
    expect((await post("not json")).status).toBe(400);
    expect(rows()).toEqual([]);
  });

  it("allows 60 an hour a person", async () => {
    m.limit.mockResolvedValue({ allowed: false, retryAfterSeconds: 9 });
    expect((await post({ workspaceId: "ws-1", firstName: "Maria" })).status).toBe(429);
    expect(m.limit).toHaveBeenCalledWith({ userId: "user-1", route: "reviews/ask", limit: 60, windowMs: 3_600_000 });
    expect(rows()).toEqual([]);
  });
});

describe("PATCH /api/reviews/ask/[askId]", () => {
  it("marks a reminder once: pressing again keeps the first time", async () => {
    m.rows = [row("a")];
    const first = await patch("a", { workspaceId: "ws-1", action: "reminded" });
    expect(first.status).toBe(200);
    const { ask } = await first.json();
    expect(ask).toEqual({ id: "a", firstName: "Maria", askedAt: "2026-12-20T00:00:00.000Z", remindedAt: expect.any(String), closedAt: null, locationName: null });
    const kept = new Date("2026-12-24T00:00:00Z");
    rows()[0].remindedAt = kept;
    const again = await patch("a", { workspaceId: "ws-1", action: "reminded" });
    expect(again.status).toBe(200);
    expect((await again.json()).ask.remindedAt).toBe(kept.toISOString());
  });

  it("closes one with No need", async () => {
    m.rows = [row("a")];
    const response = await patch("a", { workspaceId: "ws-1", action: "closed" });
    expect((await response.json()).ask).toMatchObject({ remindedAt: null, closedAt: expect.any(String) });
  });

  it("another workspace's id and an unknown one are the same 404", async () => {
    m.rows = [row("theirs", { workspaceId: "ws-2" })];
    for (const id of ["theirs", "nobody"]) {
      const response = await patch(id, { workspaceId: "ws-1", action: "reminded" });
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual(NOT_THERE);
    }
    expect(rows()[0].remindedAt).toBeNull();
  });

  it("refuses any other action", async () => {
    m.rows = [row("a")];
    expect((await patch("a", { workspaceId: "ws-1", action: "asked" })).status).toBe(400);
    expect((await patch("a", { workspaceId: "ws-1", action: "toString" })).status).toBe(400);
  });
});

describe("DELETE /api/reviews/ask/[askId]", () => {
  it("removes the name at once; one already gone is fine too", async () => {
    m.rows = [row("a"), row("b")];
    expect((await remove("a", { workspaceId: "ws-1" })).status).toBe(200);
    expect(rows().map((left) => left.id)).toEqual(["b"]);
    expect((await remove("a", { workspaceId: "ws-1" })).status).toBe(200);
  });

  it("never removes another workspace's", async () => {
    m.rows = [row("theirs", { workspaceId: "ws-2" })];
    expect((await remove("theirs", { workspaceId: "ws-1" })).status).toBe(200);
    expect(rows()).toHaveLength(1);
  });

});

describe("a paused workspace", () => {
  beforeEach(() => {
    m.rows = [row("a")];
    m.context.mockResolvedValue(PAUSED);
  });

  it("can't ask anyone new", async () => {
    expect((await post({ workspaceId: "ws-1", firstName: "Ben" })).status).toBe(403);
    expect(rows()).toHaveLength(1);
  });

  // The text has gone already: refused, the customer would be offered a second reminder.
  it.each(["reminded", "closed"])("still records %s", async (action) => {
    expect((await patch("a", { workspaceId: "ws-1", action })).status).toBe(200);
    expect(action === "reminded" ? rows()[0].remindedAt : rows()[0].closedAt).toBeInstanceOf(Date);
  });

  // The privacy page promises removal at once.
  it("still removes a name", async () => {
    expect((await remove("a", { workspaceId: "ws-1" })).status).toBe(200);
    expect(rows()).toEqual([]);
  });
});

describe("every write", () => {
  const writes = [
    ["POST", (workspaceId?: string) => post({ workspaceId, firstName: "Ben" })],
    ["PATCH", (workspaceId?: string) => patch("a", { workspaceId, action: "closed" })],
    ["DELETE", (workspaceId?: string) => remove("a", { workspaceId })],
  ] as const;

  it.each(writes)("%s refuses a page drawn for another workspace, or one that sent none, and changes nothing", async (_name, write) => {
    m.rows = [row("a")];
    const other = await write("ws-2");
    expect(other.status).toBe(409);
    expect((await other.json()).code).toBe(WORKSPACE_CHANGED_CODE);
    expect((await write()).status).toBe(400);
    expect(rows()).toEqual([row("a")]);
  });

  it.each(writes)("%s refuses a signed-out person, and one over the limit", async (_name, write) => {
    m.rows = [row("a")];
    m.context.mockResolvedValueOnce(null);
    expect((await write("ws-1")).status).toBe(401);
    m.limit.mockResolvedValue({ allowed: false, retryAfterSeconds: 9 });
    expect((await write("ws-1")).status).toBe(429);
    expect(rows()).toEqual([row("a")]);
  });
});
