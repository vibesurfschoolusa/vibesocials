import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

// R93-F item 3: OPERATING.md's billing step 4 sends the operator to the /admin
// list to find the workspaces still linked to Stripe, so the list marks them.

const h = vi.hoisted(() => ({ getOperator: vi.fn(), checkAdminRateLimit: vi.fn(), list: vi.fn() }));
vi.mock("@/lib/operator", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/operator")>()),
  getOperator: h.getOperator,
  checkAdminRateLimit: h.checkAdminRateLimit,
}));
vi.mock("@/server/admin/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/admin/queries")>()),
  listAdminWorkspaces: h.list,
}));
vi.mock("@/lib/db", () => ({ prisma: {} }));

import AdminPage from "./page";

const row = (stripeLinked: boolean) => ({
  id: "ws-1",
  name: "Surf Co",
  createdAt: new Date("2026-11-01T00:00:00Z"),
  ownerEmails: ["owner@example.com"],
  memberCount: 1,
  platforms: [],
  reconnectPlatforms: [],
  published30d: 0,
  failed30d: 0,
  storageBytes: 0,
  pausedAt: null,
  planState: "exempt",
  stripeLinked,
});

async function render(stripeLinked: boolean): Promise<string> {
  h.list.mockResolvedValue({ rows: [row(stripeLinked)], hasNextPage: false });
  return renderToStaticMarkup((await AdminPage({ searchParams: Promise.resolve({}) })) as ReactElement);
}

beforeEach(() => {
  h.getOperator.mockResolvedValue({ userId: "op-1", email: "ops@example.com" });
  h.checkAdminRateLimit.mockResolvedValue({ allowed: true });
  h.list.mockReset();
});

describe("the /admin list marks a workspace linked to Stripe", () => {
  it("shows Stripe linked on a linked row", async () => {
    expect(await render(true)).toContain("Stripe linked");
  });

  it("says nothing about Stripe on a row with no link", async () => {
    expect(await render(false)).not.toContain("Stripe");
  });
});
