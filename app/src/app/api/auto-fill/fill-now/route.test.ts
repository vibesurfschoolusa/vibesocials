import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  workspaceFindUnique: vi.fn(),
  requireOwnerContext: vi.fn(),
  checkRateLimit: vi.fn(),
  send: vi.fn(),
}));

vi.mock("@/lib/db", () => ({ prisma: { workspace: { findUnique: m.workspaceFindUnique } } }));
vi.mock("@/lib/workspace", () => ({ requireOwnerContext: m.requireOwnerContext }));
vi.mock("@/lib/rateLimit", () => ({ checkRateLimit: m.checkRateLimit }));
vi.mock("@/lib/inngest", () => ({ inngest: { send: m.send } }));

import { NextResponse } from "next/server";

import { PLAN_FEATURE_CODE } from "@/lib/planFeatures";
import { ROLE_CHANGED_MESSAGE } from "@/lib/workspaceChanged";
import { AUTO_FILL_RUN_EVENT } from "@/server/autoFill/run";

import { POST } from "./route";

const CONTEXT = { user: { id: "user-1" }, workspace: { id: "ws-1", name: "Surf Co", pausedAt: null, pausedReason: null }, role: "owner" as const };
const NOW = new Date("2026-12-17T10:00:00.000Z");

function post(body: unknown = { workspaceId: "ws-1" }): Request {
  return new Request("http://localhost/api/auto-fill/fill-now", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  for (const fn of Object.values(m)) fn.mockReset();
  vi.stubEnv("BILLING_ENABLED", "");
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  m.requireOwnerContext.mockResolvedValue(CONTEXT);
  m.checkRateLimit.mockResolvedValue({ allowed: true });
  m.workspaceFindUnique.mockResolvedValue({ autoFillEnabledAt: new Date("2026-12-01T00:00:00Z") });
  m.send.mockResolvedValue({ ids: ["evt"] });
  return () => vi.useRealTimers();
});

describe("POST /api/auto-fill/fill-now", () => {
  it("sends the run event and answers 202", async () => {
    const response = await POST(post());

    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({ ok: true, message: "Filling the next 7 days. You'll get an email in a few minutes." });
    const requestedAt = NOW.toISOString();
    expect(m.send).toHaveBeenCalledWith({
      name: AUTO_FILL_RUN_EVENT,
      data: { workspaceId: "ws-1", kind: "now", requestedAt },
      id: `auto-fill/now/ws-1/${requestedAt}`,
    });
  });

  it("takes requestedAt before the send", async () => {
    m.send.mockImplementation(async () => {
      vi.setSystemTime(new Date(NOW.getTime() + 5000));
      return {};
    });
    await POST(post());
    expect(m.send.mock.calls[0][0].data.requestedAt).toBe(NOW.toISOString());
  });

  it("answers 409 when auto-fill is off, and sends nothing", async () => {
    m.workspaceFindUnique.mockResolvedValue({ autoFillEnabledAt: null });
    const response = await POST(post());
    expect(response.status).toBe(409);
    expect((await response.json()).error).toBe("Turn on weekly auto-fill first.");
    expect(m.send).not.toHaveBeenCalled();
  });

  it("reads only this workspace's row", async () => {
    await POST(post());
    expect(m.workspaceFindUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "ws-1" } }));
  });

  it("is limited to 3 a day", async () => {
    await POST(post());
    expect(m.checkRateLimit).toHaveBeenCalledWith({ userId: "user-1", route: "auto-fill/fill-now", limit: 3, windowMs: 24 * 60 * 60 * 1000 });
    m.checkRateLimit.mockResolvedValue({ allowed: false, retryAfterSeconds: 60 });
    m.send.mockClear();
    expect((await POST(post())).status).toBe(429);
    expect(m.send).not.toHaveBeenCalled();
  });

  it("answers the plan-feature 403 when the plan lacks the feature", async () => {
    vi.stubEnv("BILLING_ENABLED", "true");
    m.requireOwnerContext.mockResolvedValue({
      ...CONTEXT,
      workspace: { ...CONTEXT.workspace, billingExempt: false, plan: "starter", planStatus: "active", trialEndsAt: null, currentPeriodEnd: new Date(Date.now() + 86_400_000) },
    });
    const response = await POST(post());
    expect(response.status).toBe(403);
    expect((await response.json()).code).toBe(PLAN_FEATURE_CODE);
    expect(m.send).not.toHaveBeenCalled();
  });

  it("answers a member with the owner-only sentence", async () => {
    m.requireOwnerContext.mockResolvedValue(NextResponse.json({ error: ROLE_CHANGED_MESSAGE }, { status: 403 }));
    const response = await POST(post());
    expect(response.status).toBe(403);
    expect((await response.json()).error).toBe(ROLE_CHANGED_MESSAGE);
    expect(m.send).not.toHaveBeenCalled();
  });

  it("answers 401 when signed out", async () => {
    m.requireOwnerContext.mockResolvedValue(NextResponse.json({ error: "signed out" }, { status: 401 }));
    expect((await POST(post())).status).toBe(401);
  });

  it("refuses another workspace's id", async () => {
    const response = await POST(post({ workspaceId: "ws-2" }));
    expect(response.status).toBe(409);
    expect((await response.json()).code).toBe("WORKSPACE_CHANGED");
    expect(m.send).not.toHaveBeenCalled();
  });

  it("answers the paused refusal for a paused workspace", async () => {
    m.requireOwnerContext.mockResolvedValue({
      ...CONTEXT,
      workspace: { ...CONTEXT.workspace, pausedAt: new Date("2026-12-01T00:00:00Z"), pausedReason: "Unpaid invoice." },
    });
    const response = await POST(post());
    expect(response.status).toBe(403);
    expect((await response.json()).code).toBe("WORKSPACE_PAUSED");
    expect(m.send).not.toHaveBeenCalled();
  });

  it("says nothing was started when the event can't be sent", async () => {
    m.send.mockRejectedValue(new Error("down"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    const response = await POST(post());
    expect(response.status).toBe(500);
    expect((await response.json()).error).toBe("Couldn't start the fill. Nothing was booked. Try again in a minute.");
  });
});
