import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({ findMany: vi.fn(), count: vi.fn(), deleteMany: vi.fn() }));
vi.mock("@/lib/db", () => ({ prisma: { reviewAsk: m } }));

import { askState } from "@/lib/reviewAsk";

import { clearOldReviewAsks, countRemindersDue, loadReviewAsks } from "./reviewAsks";

const DAY = 86_400_000;
const NOW = new Date("2026-12-28T15:00:00.000Z");
const ago = (days: number) => new Date(NOW.getTime() - days * DAY);
const row = (id: string, askedAt: Date) => ({ id, firstName: id, askedAt, remindedAt: null, closedAt: null, locationName: `at ${id}` });

beforeEach(() => {
  for (const mock of Object.values(m)) mock.mockReset();
  m.findMany.mockResolvedValue([]);
  m.count.mockResolvedValue(0);
});

describe("loadReviewAsks", () => {
  it("reads this workspace's last 90 days, newest first, at most 100, and never who asked", async () => {
    m.findMany.mockResolvedValueOnce([row("Maria", ago(1))]);
    m.count.mockResolvedValue(1);
    expect(await loadReviewAsks("ws-1", NOW)).toEqual({
      asks: [{ id: "Maria", firstName: "Maria", askedAt: ago(1).toISOString(), remindedAt: null, closedAt: null, locationName: "at Maria" }],
      askedLast30Days: 1,
    });
    const query = m.findMany.mock.calls[0][0];
    expect(query.where).toEqual({ workspaceId: "ws-1", askedAt: { gt: ago(90) } });
    expect(query.take).toBe(100);
    expect(query.orderBy[0]).toEqual({ askedAt: "desc" });
    expect(Object.keys(query.select).sort()).toEqual(["askedAt", "closedAt", "firstName", "id", "locationName", "remindedAt"]);
    expect(m.count).toHaveBeenCalledWith({ where: { workspaceId: "ws-1", askedAt: { gt: ago(30) } } });
  });

  // Over 100 asks in a few days: Needs you counts a reminder this page must then show.
  it("keeps people to remind who are older than the newest 100, each once", async () => {
    m.findMany.mockResolvedValueOnce([row("new", ago(1)), row("both", ago(4))]);
    m.findMany.mockResolvedValueOnce([row("both", ago(4)), row("old", ago(10))]);
    const { asks } = await loadReviewAsks("ws-1", NOW);
    expect(asks.map((ask) => ask.id)).toEqual(["new", "both", "old"]);
  });
});

describe("countRemindersDue", () => {
  it("counts what the page's Remind once shows: the same rows and the same most", async () => {
    m.count.mockResolvedValue(3);
    expect(await countRemindersDue("ws-1", NOW)).toBe(3);
    const { where, take } = m.count.mock.calls[0][0];
    expect(where).toEqual({ workspaceId: "ws-1", askedAt: { gt: ago(30), lte: ago(3) }, remindedAt: null, closedAt: null });
    await loadReviewAsks("ws-1", NOW);
    expect(m.findMany.mock.calls[1][0]).toMatchObject({ where, take });
    // The page's own rule at both ends of the window.
    expect(askState(row("a", where.askedAt.lte), NOW.getTime())).toBe("remind");
    expect(askState(row("b", where.askedAt.gt), NOW.getTime())).toBe("asked");
  });
});

describe("clearOldReviewAsks", () => {
  it("deletes what was asked 90 days ago or more", async () => {
    m.deleteMany.mockResolvedValue({ count: 4 });
    expect(await clearOldReviewAsks(NOW)).toBe(4);
    expect(m.deleteMany).toHaveBeenCalledWith({ where: { askedAt: { lte: ago(90) } } });
  });

  it("a failure never stops the rest of the clean-up", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    m.deleteMany.mockRejectedValue(new Error("down"));
    expect(await clearOldReviewAsks(NOW)).toBe(0);
    warn.mockRestore();
  });
});
