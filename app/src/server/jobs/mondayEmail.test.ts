import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Owner = { userId: string; email: string; timeZone?: string | null; notifyMondayEmail?: boolean; emailVerifiedAt?: Date };
type Row = { id: string; name: string; createdAt: Date; autoFillTimeZone: string | null } & Record<string, unknown>;

const m = vi.hoisted(() => ({
  workspaces: [] as unknown[],
  owners: {} as Record<string, unknown[]>,
  memberFindMany: vi.fn(),
  readLastWeek: vi.fn(),
  send: vi.fn(),
}));

type After = { OR: [{ createdAt: { gt: Date } }, { createdAt: Date; id: { gt: string } }] } | undefined;
const rowsAfter = (where: After) =>
  (m.workspaces as Row[])
    .filter(
      (row) =>
        !where ||
        row.createdAt > where.OR[0].createdAt.gt ||
        (row.createdAt.getTime() === where.OR[1].createdAt.getTime() && row.id > where.OR[1].id.gt),
    )
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || (a.id < b.id ? -1 : 1));

// Only reads exist here: the job stores nothing, and any write throws.
vi.mock("@/lib/db", () => ({
  prisma: {
    workspace: {
      findMany: async ({ where, take }: { where: After; take: number }) => rowsAfter(where).slice(0, take),
      count: async ({ where }: { where: After }) => rowsAfter(where).length,
    },
    workspaceMember: { findMany: (...args: unknown[]) => m.memberFindMany(...args) },
  },
}));
vi.mock("@/server/mondayEmail/lastWeek", () => ({ readLastWeek: m.readLastWeek }));
vi.mock("@/server/notifications/email", () => ({ sendEmailOutcome: m.send }));
vi.mock("@/lib/logger", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import { logger } from "@/lib/logger";

import { MONDAY_EMAIL_RUN_BUDGET_MS, MONDAY_EMAIL_SEND_INTERVAL_MS, runMondayEmails } from "./mondayEmail";

const NOW = new Date("2026-12-28T13:30:00Z");
const WEEK = {
  firstDay: "2026-12-21",
  lastDay: "2026-12-27",
  posts: 3,
  reviews: { state: "none" },
  calls: { state: "none" },
  hasLocation: false,
};
const QUIET = { ...WEEK, posts: 0 };

const sleep = vi.fn<(ms: number) => Promise<void>>();
const run = (clock?: () => number) => runMondayEmails({ now: NOW, sleep, clock });
const keys = () => m.send.mock.calls.map((call) => call[1].idempotencyKey);
const readFor = () => m.readLastWeek.mock.calls.map((call) => call[0]);

function add(id: string, day: number, owners: Owner[] = [{ userId: `u-${id}`, email: `${id}@example.com` }], over: Partial<Row> = {}) {
  (m.workspaces as Row[]).push({
    id,
    name: `Name of ${id}`,
    createdAt: new Date(Date.UTC(2026, 0, day)),
    pausedAt: null,
    autoFillTimeZone: null,
    ...over,
  });
  m.owners[id] = owners;
}

beforeEach(() => {
  m.workspaces.length = 0;
  m.owners = {};
  for (const mock of [m.memberFindMany, m.readLastWeek, m.send, sleep]) mock.mockReset();
  for (const level of ["info", "warn", "error"] as const) vi.mocked(logger[level]).mockReset();
  vi.stubEnv("NEXTAUTH_URL", "https://app.example.com");
  sleep.mockResolvedValue(undefined);
  m.readLastWeek.mockResolvedValue(WEEK);
  m.send.mockResolvedValue({ sent: true });
  // The job's owner query filters on the switch; withOperatorOwnership's doesn't.
  m.memberFindMany.mockImplementation(async ({ where }: { where: { workspaceId: string; role: string; user?: { notifyMondayEmail: boolean } } }) => {
    expect(where.role).toBe("owner");
    return ((m.owners[where.workspaceId] ?? []) as Owner[])
      .filter((owner) => !where.user || (owner.notifyMondayEmail ?? true) === where.user.notifyMondayEmail)
      .map(({ userId, email, timeZone = null, emailVerifiedAt = null }) => ({ userId, user: { email, timeZone, emailVerifiedAt } }));
  });
});

afterEach(() => vi.unstubAllEnvs());

describe("runMondayEmails", () => {
  it("one email per owner, oldest workspace first, 600 ms apart, with a key for the week", async () => {
    add("ws-b", 2);
    add("ws-a", 1, [
      { userId: "u-1", email: "one@example.com" },
      { userId: "u-2", email: "two@example.com" },
    ]);

    const result = await run();

    expect(keys()).toEqual(["monday-email/ws-a/2026-12-21/u-1", "monday-email/ws-a/2026-12-21/u-2", "monday-email/ws-b/2026-12-21/u-ws-b"]);
    expect(m.send.mock.calls[0][0]).toMatchObject({ to: "one@example.com", subject: "Name of ws-a last week: 3 posts" });
    expect(sleep.mock.calls).toEqual([[MONDAY_EMAIL_SEND_INTERVAL_MS], [MONDAY_EMAIL_SEND_INTERVAL_MS]]);
    expect(MONDAY_EMAIL_SEND_INTERVAL_MS).toBe(600);
    expect(result).toEqual({ emailed: 3, nothingToTell: 0, skipped: 0, held: 0, failed: 0, errors: 0, left: 0 });
  });

  it("reads past the first page of workspaces", async () => {
    for (let n = 0; n < 120; n++) add(`ws-${String(n).padStart(3, "0")}`, 1 + (n % 7));
    expect((await run()).emailed).toBe(120);
    expect(new Set(readFor()).size).toBe(120);
  });

  it("no owner with the switch on: nothing is read from Google", async () => {
    add("ws-off", 1, [{ userId: "u", email: "u@example.com", notifyMondayEmail: false }]);
    expect(await run()).toMatchObject({ skipped: 1, emailed: 0 });
    expect(m.readLastWeek).not.toHaveBeenCalled();
  });

  it("only the owner with the switch on gets it", async () => {
    add("ws-1", 1, [
      { userId: "u-off", email: "off@example.com", notifyMondayEmail: false },
      { userId: "u-on", email: "on@example.com" },
    ]);
    await run();
    expect(m.send.mock.calls.map((call) => call[0].to)).toEqual(["on@example.com"]);
  });

  it("a paused workspace gets none", async () => {
    add("ws-paused", 1, undefined, { pausedAt: new Date("2026-12-01T00:00:00Z") });
    expect(await run()).toMatchObject({ skipped: 1 });
    expect(m.readLastWeek).not.toHaveBeenCalled();
  });

  it("a trial that ended gets none, unless an operator is among the owners", async () => {
    vi.stubEnv("BILLING_ENABLED", "true");
    vi.stubEnv("ADMIN_EMAILS", "ops@example.com");
    const ended = { billingExempt: false, plan: null, planStatus: null, trialEndsAt: new Date("2026-12-01T00:00:00Z"), currentPeriodEnd: null };
    add("ws-ended", 1, undefined, ended);
    add("ws-operator", 2, [{ userId: "u-ops", email: "ops@example.com", emailVerifiedAt: new Date("2026-01-01T00:00:00Z") }], ended);
    expect(await run()).toMatchObject({ skipped: 1, emailed: 1 });
    expect(readFor()).toEqual(["ws-operator"]);
  });

  it("the time zone: the first owner who gets it and has a usable one, else auto-fill's, else UTC", async () => {
    const owner = (userId: string, timeZone: string | null, notifyMondayEmail = true) => ({ userId, email: `${userId}@example.com`, timeZone, notifyMondayEmail });
    add("ws-1", 1, [owner("a", "Asia/Tokyo", false), owner("b", "Not/AZone"), owner("c", "Europe/Madrid"), owner("d", "America/New_York")], {
      autoFillTimeZone: "America/Chicago",
    });
    add("ws-2", 2, [owner("e", null)], { autoFillTimeZone: "America/Chicago" });
    add("ws-3", 3, [owner("f", null)], { autoFillTimeZone: "Bad/Zone" });
    await run();
    expect(m.readLastWeek.mock.calls).toEqual([
      ["ws-1", NOW, "Europe/Madrid"],
      ["ws-2", NOW, "America/Chicago"],
      ["ws-3", NOW, "UTC"],
    ]);
    expect(m.memberFindMany.mock.calls[0][0]).toMatchObject({ orderBy: { userId: "asc" } });
  });

  it("nothing to tell: no email", async () => {
    add("ws-quiet", 1);
    m.readLastWeek.mockResolvedValue(QUIET);
    expect(await run()).toMatchObject({ nothingToTell: 1, emailed: 0 });
    expect(m.send).not.toHaveBeenCalled();
  });

  it("a crash on one workspace never stops the others", async () => {
    add("ws-bad", 1);
    add("ws-good", 2);
    m.readLastWeek.mockRejectedValueOnce(new Error("db down"));
    expect(await run()).toMatchObject({ errors: 1, emailed: 1 });
  });

  it("Google never answered for one workspace: its email still goes, and so does the next one's", async () => {
    add("ws-slow", 1);
    add("ws-next", 2);
    const late = { state: "problem", problem: "try-later" };
    m.readLastWeek.mockResolvedValueOnce({ ...WEEK, reviews: late, calls: late });
    expect(await run()).toMatchObject({ emailed: 2, errors: 0 });
    expect(m.send.mock.calls[0][0].html).toContain("Your Google reviews and calls couldn't be loaded this time.");
  });

  it("a held, a refused and a thrown send are counted, logged without the address, and the rest go on", async () => {
    add("ws-1", 1, ["a", "b", "c", "d"].map((id) => ({ userId: id, email: `${id}@example.com` })));
    m.send
      .mockImplementationOnce(async (_email, options) => {
        options.onHeld();
        return { sent: false, reason: "try_later" };
      })
      .mockResolvedValueOnce({ sent: false, reason: "refused" })
      .mockRejectedValueOnce(new Error("boom"));
    expect(await run()).toMatchObject({ held: 1, failed: 2, emailed: 1 });
    const logged = JSON.stringify([vi.mocked(logger.warn).mock.calls, vi.mocked(logger.error).mock.calls, vi.mocked(logger.info).mock.calls]);
    expect(logged).not.toContain("@example.com");
  });

  it("starts no workspace after 240 seconds, and says how many were left", async () => {
    for (const day of [1, 2, 3, 4]) add(`ws-${day}`, day);
    let time = 0;
    m.readLastWeek.mockImplementation(async () => {
      time += 130_000;
      return WEEK;
    });
    expect(MONDAY_EMAIL_RUN_BUDGET_MS).toBe(240_000);
    expect(await run(() => time)).toMatchObject({ emailed: 2, left: 2 });
    expect(logger.warn).toHaveBeenCalledWith(expect.any(String), { count: 2 });
  });

  it("the step run twice sends the same keys, so the email service drops the second", async () => {
    add("ws-1", 1);
    await run();
    await runMondayEmails({ now: new Date(NOW.getTime() + 3_600_000), sleep });
    expect(keys()).toEqual(["monday-email/ws-1/2026-12-21/u-ws-1", "monday-email/ws-1/2026-12-21/u-ws-1"]);
  });

  it("logs counts only", async () => {
    add("ws-1", 1);
    const result = await run();
    expect(vi.mocked(logger.info).mock.calls).toEqual([["[monday-email] Run complete", { ...result }]]);
  });
});
