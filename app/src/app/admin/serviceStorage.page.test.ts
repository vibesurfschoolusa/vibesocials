import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

// R105-B item 1: the /admin list shows the service's stored total against the
// ceiling, next to each workspace's own storage, so the operator sees the
// Blob store filling before Vercel switches it off.

const h = vi.hoisted(() => ({
  getOperator: vi.fn(),
  checkAdminRateLimit: vi.fn(),
  list: vi.fn(),
  readServiceStorage: vi.fn(),
}));
vi.mock("@/lib/operator", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/operator")>()),
  getOperator: h.getOperator,
  checkAdminRateLimit: h.checkAdminRateLimit,
}));
vi.mock("@/server/admin/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/admin/queries")>()),
  listAdminWorkspaces: h.list,
}));
vi.mock("@/server/usage/storageCeiling", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/usage/storageCeiling")>()),
  readServiceStorage: h.readServiceStorage,
}));
vi.mock("@/lib/db", () => ({ prisma: {} }));

import AdminPage from "./page";

async function render(): Promise<string> {
  return renderToStaticMarkup((await AdminPage({ searchParams: Promise.resolve({}) })) as ReactElement);
}

beforeEach(() => {
  h.getOperator.mockResolvedValue({ userId: "op-1", email: "ops@example.com" });
  h.checkAdminRateLimit.mockResolvedValue({ allowed: true });
  h.list.mockReset();
  h.list.mockResolvedValue({ rows: [], hasNextPage: false });
  h.readServiceStorage.mockReset();
});

describe("the /admin list's service storage line", () => {
  // R106-L fix round 2: the measured total and when it was measured.
  it("shows the measured total and its time against the ceiling", async () => {
    h.readServiceStorage.mockResolvedValue({
      measured: true,
      storage: { storedBytes: 712_000_000, limitBytes: 1_000_000_000, measuredAt: new Date("2026-12-05T06:25:00Z") },
    });
    expect(await render()).toContain(
      "File storage, all workspaces: 712 MB of the 1.0 GB ceiling (71%): measured 2026-12-05 06:25 UTC, plus uploads since. From 70%, uploads to self-serve workspaces are refused.",
    );
  });

  it("says when it hasn't been measured", async () => {
    h.readServiceStorage.mockResolvedValue({ measured: false, lastMeasuredAt: null });
    expect(await render()).toContain("File storage, all workspaces: not measured yet.");
  });

  it("says so when the total couldn't be read", async () => {
    h.readServiceStorage.mockResolvedValue(null);
    expect(await render()).toContain("File storage, all workspaces: couldn&#x27;t be read just now.");
  });
});
