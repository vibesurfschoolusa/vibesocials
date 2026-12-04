import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * R85-S item 3: /admin reads two counters the budget files write. The keys are
 * built here, so these tests run the real budget code and compare the key it
 * used: a rename there breaks a test here, not silently the page.
 */

const db = vi.hoisted(() => ({
  memberFindMany: vi.fn(),
  workspaceFindUnique: vi.fn(),
  rateFindMany: vi.fn(),
  rateUpsert: vi.fn(),
  rateUpdate: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  prisma: {
    workspaceMember: { findMany: db.memberFindMany },
    // R85-A: the AI budget reads the plan to decide an unconfirmed owner's allowance.
    workspace: { findUnique: db.workspaceFindUnique },
    rateLimitEntry: { findMany: db.rateFindMany, upsert: db.rateUpsert, update: db.rateUpdate },
  },
}));

import { AI_LIMITS, checkWorkspaceAiQuota } from "@/lib/aiGuards";
import { consumeUploadDayBytes, UPLOAD_BYTES_PER_DAY } from "@/app/api/upload/uploadBudget";

import { AI_OWNER_DAILY_LIMIT, aiOwnerDayKey, UPLOAD_DAILY_BYTES, uploadBytesDayKey } from "./personUsage";

const NOW = new Date("2026-12-04T15:30:00Z");

beforeEach(() => {
  for (const mock of Object.values(db)) mock.mockReset();
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
});

describe("the counter keys /admin reads", () => {
  it("are the key the AI budget counts an owner's calls under", async () => {
    db.memberFindMany.mockResolvedValue([
      { userId: "u-1", user: { email: "owner@example.com", emailVerifiedAt: null, name: null } },
    ]);
    db.workspaceFindUnique.mockResolvedValue(null);
    // Every budget reads as spent, so the check stops before counting anything.
    db.rateFindMany.mockImplementation(async (args: { where: { key: { in: string[] } } }) =>
      args.where.key.in.map((key) => ({ key, count: 1_000_000 })),
    );
    await checkWorkspaceAiQuota("ws-1");
    const keys: string[] = db.rateFindMany.mock.calls[0][0].where.key.in;
    expect(keys).toContain(aiOwnerDayKey("u-1", NOW));
  });

  it("are the key the upload budget counts a person's bytes under", async () => {
    db.rateUpsert.mockResolvedValue({ count: 1 });
    await consumeUploadDayBytes("u-1", 1024, NOW.getTime());
    expect(db.rateUpsert.mock.calls[0][0].where.key).toBe(uploadBytesDayKey("u-1", NOW));
  });

  it("change with the UTC day", () => {
    const tomorrow = new Date(NOW.getTime() + 24 * 60 * 60 * 1000);
    expect(aiOwnerDayKey("u-1", tomorrow)).not.toBe(aiOwnerDayKey("u-1", NOW));
    expect(uploadBytesDayKey("u-1", tomorrow)).not.toBe(uploadBytesDayKey("u-1", NOW));
  });

  it("come with the budgets' own limits", () => {
    expect(AI_OWNER_DAILY_LIMIT).toBe(AI_LIMITS.ownerDailyCalls);
    expect(UPLOAD_DAILY_BYTES).toBe(UPLOAD_BYTES_PER_DAY);
  });
});
