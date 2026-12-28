import { expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({ order: [] as string[], deleteMany: vi.fn() }));
vi.mock("@/lib/db", () => ({
  prisma: {
    reviewAsk: { deleteMany: m.deleteMany },
    pendingConnection: { deleteMany: vi.fn(async () => ({ count: 0 })) },
  },
}));
vi.mock("@vercel/blob", () => ({
  del: vi.fn(),
  head: vi.fn(),
  list: vi.fn(async () => {
    m.order.push("list files");
    return { blobs: [], folders: [], hasMore: false };
  }),
}));
vi.mock("@/server/usage/usageLog", () => ({ pruneUsageEvents: vi.fn(async () => 0) }));
vi.mock("@/server/auth/undoWindow", () => ({ clearPassedUndoWindows: vi.fn(async () => 0) }));

import { orphanBlobSweep } from "./orphanBlobSweep";

// The privacy page's 90 days: gone in the daily clean-up, before the file
// listing, whose failure ends the run.
it("the daily clean-up deletes the names asked 90 days ago, before it lists files", async () => {
  m.deleteMany.mockImplementation(async () => {
    m.order.push("delete names");
    return { count: 2 };
  });
  const steps: string[] = [];
  const step = { run: async (id: string, work: () => unknown) => (steps.push(id), work()) };
  const { fn } = orphanBlobSweep as unknown as { fn: (args: unknown) => Promise<Record<string, unknown>> };
  const before = Date.now() - 90 * 86_400_000;
  const summary = await fn({ step, runId: "run-1" });
  expect(steps).toEqual(["sweep"]);
  expect(summary.reviewAsksDeleted).toBe(2);
  const { lte } = m.deleteMany.mock.calls[0][0].where.askedAt;
  expect(Math.abs(lte.getTime() - before)).toBeLessThan(5_000);
  expect(m.order.slice(0, 2)).toEqual(["delete names", "list files"]);
});
