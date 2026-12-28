import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  workspaceFindUnique: vi.fn(),
  workspaceUpdate: vi.fn(),
  connectionFindMany: vi.fn(),
  runFindFirst: vi.fn(),
  getWorkspaceContext: vi.fn(),
  requireOwnerContext: vi.fn(),
  isWorkspaceOwner: vi.fn(),
  checkRateLimit: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  prisma: {
    workspace: { findUnique: m.workspaceFindUnique, update: m.workspaceUpdate },
    socialConnection: { findMany: m.connectionFindMany },
    autoFillRun: { findFirst: m.runFindFirst },
  },
}));
vi.mock("@/lib/workspace", () => ({
  getWorkspaceContext: m.getWorkspaceContext,
  requireOwnerContext: m.requireOwnerContext,
  isWorkspaceOwner: m.isWorkspaceOwner,
}));
vi.mock("@/lib/rateLimit", () => ({ checkRateLimit: m.checkRateLimit }));

import { NextResponse } from "next/server";

import { AUTO_FILL_DEFAULT_PLATFORMS } from "@/lib/autoFill";
import { PLAN_FEATURE_CODE } from "@/lib/planFeatures";
import { ROLE_CHANGED_MESSAGE } from "@/lib/workspaceChanged";

import { GET, PUT } from "./route";

const CONTEXT = { user: { id: "user-1" }, workspace: { id: "ws-1", name: "Surf Co", pausedAt: null, pausedReason: null }, role: "owner" as const };
const SLOTS = [{ day: 1, time: "09:00" }];
const BODY = { workspaceId: "ws-1", enabled: true, platforms: ["instagram", "youtube"], includeChildren: false, timeZone: "America/New_York" };

function row(overrides: Record<string, unknown> = {}) {
  return {
    autoFillEnabledAt: null,
    autoFillUserId: null,
    autoFillTimeZone: null,
    autoFillPlatforms: [],
    autoFillIncludeChildren: false,
    autoFillPicturePosts: false,
    brandColor: null,
    logoUrl: null,
    postingSlots: SLOTS,
    ...overrides,
  };
}

function put(body: unknown = BODY): Request {
  return new Request("http://localhost/api/auto-fill", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

function get(query = "?workspaceId=ws-1"): Request {
  return new Request(`http://localhost/api/auto-fill${query}`);
}

beforeEach(() => {
  for (const fn of Object.values(m)) fn.mockReset();
  vi.stubEnv("BILLING_ENABLED", "");
  m.getWorkspaceContext.mockResolvedValue(CONTEXT);
  m.requireOwnerContext.mockResolvedValue(CONTEXT);
  m.checkRateLimit.mockResolvedValue({ allowed: true });
  m.workspaceFindUnique.mockResolvedValue(row());
  m.workspaceUpdate.mockResolvedValue({});
  m.connectionFindMany.mockResolvedValue([]);
  m.runFindFirst.mockResolvedValue(null);
  m.isWorkspaceOwner.mockResolvedValue(true);
});

describe("GET /api/auto-fill", () => {
  it("answers the defaults for a workspace that never saved settings", async () => {
    m.workspaceFindUnique.mockResolvedValue(row());
    const response = await GET(get());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      enabled: false,
      platforms: [...AUTO_FILL_DEFAULT_PLATFORMS],
      includeChildren: false,
      picturePosts: false,
      brandColor: null,
      hasLogo: false,
      timeZone: null,
      postingTimes: 1,
      usablePlatforms: [],
      stoppedBecauseOwnerLeft: false,
      lastRun: null,
    });
  });

  it("answers the saved settings, the usable platforms and the newest run", async () => {
    m.workspaceFindUnique.mockResolvedValue(
      row({
        autoFillEnabledAt: new Date("2026-12-01T00:00:00Z"),
        autoFillUserId: "user-1",
        autoFillTimeZone: "Europe/Paris",
        autoFillPlatforms: ["x"],
        autoFillIncludeChildren: true,
        autoFillPicturePosts: true,
        brandColor: "#0a5c8a",
        logoUrl: "https://store.public.blob.vercel-storage.com/logos/a.png",
        postingSlots: [...SLOTS, { day: 3, time: "09:00" }],
      }),
    );
    m.connectionFindMany.mockResolvedValue([{ platform: "instagram" }, { platform: "x" }]);
    m.runFindFirst.mockResolvedValue({ kind: "now", status: "done", postsBooked: 4, updatedAt: new Date("2026-12-10T08:30:00Z") });

    const body = await (await GET(get())).json();

    expect(body).toEqual({
      enabled: true,
      platforms: ["x"],
      includeChildren: true,
      picturePosts: true,
      brandColor: "#0a5c8a",
      hasLogo: true,
      timeZone: "Europe/Paris",
      postingTimes: 2,
      usablePlatforms: ["instagram", "x"],
      stoppedBecauseOwnerLeft: false,
      lastRun: { kind: "now", status: "done", postsBooked: 4, at: "2026-12-10T08:30:00.000Z" },
    });
  });

  // Review 27 Dec 2026: ticked and connected, Google looked fine here while every run left it out.
  it("says Google needs its business location, and does not call it usable", async () => {
    const google = (locationName: string | null) => [{ platform: "google_business_profile", metadata: { locationName } }];
    m.connectionFindMany.mockResolvedValue(google(null));
    expect(await (await GET(get())).json()).toMatchObject({ usablePlatforms: [], googleNeedsLocation: true });
    m.connectionFindMany.mockResolvedValue(google("accounts/1/locations/2"));
    const body = await (await GET(get())).json();
    expect(body.usablePlatforms).toEqual(["google_business_profile"]);
    expect(body).not.toHaveProperty("googleNeedsLocation");
  });

  it("reads only this workspace's connections that work, and its newest run", async () => {
    await GET(get());
    expect(m.connectionFindMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ workspaceId: "ws-1", needsReconnect: false }) }),
    );
    expect(m.runFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { workspaceId: "ws-1" }, orderBy: { createdAt: "desc" } }),
    );
  });

  it("says it stopped when the person who turned it on is no longer an owner", async () => {
    m.workspaceFindUnique.mockResolvedValue(row({ autoFillEnabledAt: new Date(), autoFillUserId: "user-9" }));
    m.isWorkspaceOwner.mockResolvedValue(false);
    expect((await (await GET(get())).json()).stoppedBecauseOwnerLeft).toBe(true);
    expect(m.isWorkspaceOwner).toHaveBeenCalledWith("user-9", "ws-1");
  });

  it("says it stopped when no person is recorded", async () => {
    m.workspaceFindUnique.mockResolvedValue(row({ autoFillEnabledAt: new Date(), autoFillUserId: null }));
    expect((await (await GET(get())).json()).stoppedBecauseOwnerLeft).toBe(true);
  });

  it("does not say it stopped when auto-fill is off", async () => {
    m.workspaceFindUnique.mockResolvedValue(row({ autoFillUserId: null }));
    expect((await (await GET(get())).json()).stoppedBecauseOwnerLeft).toBe(false);
  });

  it("adds pausedByPlan when the plan lacks the feature", async () => {
    vi.stubEnv("BILLING_ENABLED", "true");
    m.getWorkspaceContext.mockResolvedValue({
      ...CONTEXT,
      role: "member",
      workspace: { ...CONTEXT.workspace, billingExempt: false, plan: "starter", planStatus: "active", trialEndsAt: null, currentPeriodEnd: new Date(Date.now() + 86_400_000) },
    });
    expect((await (await GET(get())).json()).pausedByPlan).toBe(true);
  });

  it("answers a member", async () => {
    m.getWorkspaceContext.mockResolvedValue({ ...CONTEXT, role: "member" });
    expect((await GET(get())).status).toBe(200);
  });

  it("answers 401 when signed out", async () => {
    m.getWorkspaceContext.mockResolvedValue(null);
    expect((await GET(get())).status).toBe(401);
  });

  it("refuses a page drawn for another workspace", async () => {
    const response = await GET(get("?workspaceId=ws-2"));
    expect(response.status).toBe(409);
    expect((await response.json()).code).toBe("WORKSPACE_CHANGED");
    expect(m.workspaceFindUnique).not.toHaveBeenCalled();
  });
});

describe("PUT /api/auto-fill", () => {
  it("turns it on: keeps nothing old, records the caller, and answers the GET shape", async () => {
    m.workspaceFindUnique
      .mockResolvedValueOnce(row())
      .mockResolvedValue(row({ autoFillEnabledAt: new Date(), autoFillUserId: "user-1", autoFillPlatforms: ["instagram", "youtube"], autoFillTimeZone: "America/New_York" }));

    const response = await PUT(put());

    expect(response.status).toBe(200);
    const data = m.workspaceUpdate.mock.calls[0][0];
    expect(data.where).toEqual({ id: "ws-1" });
    expect(data.data).toMatchObject({
      autoFillUserId: "user-1",
      autoFillTimeZone: "America/New_York",
      autoFillPlatforms: ["instagram", "youtube"],
      autoFillIncludeChildren: false,
    });
    expect(data.data.autoFillEnabledAt).toBeInstanceOf(Date);
    const body = await response.json();
    expect(body).toMatchObject({ enabled: true, platforms: ["instagram", "youtube"], timeZone: "America/New_York", postingTimes: 1 });
  });

  it("keeps the time it was first turned on when it is already on", async () => {
    const since = new Date("2026-12-01T00:00:00Z");
    m.workspaceFindUnique.mockResolvedValue(row({ autoFillEnabledAt: since, autoFillUserId: "user-1" }));
    await PUT(put());
    expect(m.workspaceUpdate.mock.calls[0][0].data.autoFillEnabledAt).toEqual(since);
  });

  it("gives the caller the run again when the earlier owner has left", async () => {
    m.workspaceFindUnique.mockResolvedValue(row({ autoFillEnabledAt: new Date(), autoFillUserId: "user-9" }));
    m.isWorkspaceOwner.mockResolvedValue(false);
    await PUT(put());
    expect(m.workspaceUpdate.mock.calls[0][0].data.autoFillUserId).toBe("user-1");
  });

  it("turns it off: clears the time and keeps the choices", async () => {
    m.workspaceFindUnique.mockResolvedValue(row({ autoFillEnabledAt: new Date(), autoFillUserId: "user-1" }));
    const response = await PUT(put({ ...BODY, enabled: false }));
    expect(response.status).toBe(200);
    const data = m.workspaceUpdate.mock.calls[0][0].data;
    expect(data.autoFillEnabledAt).toBeNull();
    expect(data.autoFillPlatforms).toEqual(["instagram", "youtube"]);
  });

  it("stores a color sent with the card, and leaves the picture posts switch alone", async () => {
    await PUT(put({ ...BODY, picturePosts: true, brandColor: "#0a5c8a" }));
    const { data } = m.workspaceUpdate.mock.calls[0][0];
    expect(data).toMatchObject({ autoFillPlatforms: ["instagram", "youtube"], brandColor: "#0a5c8a" });
    expect(data).not.toHaveProperty("autoFillPicturePosts");
  });

  it("keeps the stored switch and color for a page that sends neither", async () => {
    m.workspaceFindUnique.mockResolvedValue(row({ autoFillPicturePosts: true, brandColor: "#0a5c8a" }));
    const response = await PUT(put());
    const { data } = m.workspaceUpdate.mock.calls[0][0];
    expect(data).not.toHaveProperty("autoFillPicturePosts");
    expect(data).not.toHaveProperty("brandColor");
    expect(await response.json()).toMatchObject({ picturePosts: true, brandColor: "#0a5c8a" });
  });

  it("refuses turning on with no posting times", async () => {
    m.workspaceFindUnique.mockResolvedValue(row({ postingSlots: null }));
    const response = await PUT(put());
    expect(response.status).toBe(400);
    expect((await response.json()).error).toBe("Add at least one posting time first (Settings, Posting times).");
    expect(m.workspaceUpdate).not.toHaveBeenCalled();
  });

  it("lets it be turned off with no posting times", async () => {
    m.workspaceFindUnique.mockResolvedValue(row({ postingSlots: null }));
    expect((await PUT(put({ ...BODY, enabled: false }))).status).toBe(200);
  });

  it("answers 400 with the validator's sentence for a bad body", async () => {
    const response = await PUT(put({ ...BODY, platforms: ["tiktok"] }));
    expect(response.status).toBe(400);
    expect((await response.json()).error).toMatch(/TikTok can't be auto-filled/);
    expect(m.workspaceUpdate).not.toHaveBeenCalled();
  });

  it("answers the plan-feature 403 when the plan lacks the feature", async () => {
    vi.stubEnv("BILLING_ENABLED", "true");
    m.requireOwnerContext.mockResolvedValue({
      ...CONTEXT,
      workspace: { ...CONTEXT.workspace, billingExempt: false, plan: "starter", planStatus: "active", trialEndsAt: null, currentPeriodEnd: new Date(Date.now() + 86_400_000) },
    });
    const response = await PUT(put());
    expect(response.status).toBe(403);
    expect((await response.json()).code).toBe(PLAN_FEATURE_CODE);
    expect(m.workspaceUpdate).not.toHaveBeenCalled();
  });

  it("lets a Starter-plan owner turn it off", async () => {
    vi.stubEnv("BILLING_ENABLED", "true");
    const starter = { ...CONTEXT, workspace: { ...CONTEXT.workspace, billingExempt: false, plan: "starter", planStatus: "active", trialEndsAt: null, currentPeriodEnd: new Date(Date.now() + 86_400_000) } };
    m.requireOwnerContext.mockResolvedValue(starter);
    m.workspaceFindUnique.mockResolvedValue(row({ autoFillEnabledAt: new Date(), autoFillUserId: "user-1" }));

    const response = await PUT(put({ ...BODY, enabled: false }));

    expect(response.status).toBe(200);
    expect(m.workspaceUpdate.mock.calls[0][0].data.autoFillEnabledAt).toBeNull();
    expect(await response.json()).toMatchObject({ pausedByPlan: true, platforms: expect.any(Array), postingTimes: 1 });
  });

  it("answers a member with the owner-only sentence", async () => {
    m.requireOwnerContext.mockResolvedValue(NextResponse.json({ error: ROLE_CHANGED_MESSAGE }, { status: 403 }));
    const response = await PUT(put());
    expect(response.status).toBe(403);
    expect((await response.json()).error).toBe(ROLE_CHANGED_MESSAGE);
    expect(m.workspaceUpdate).not.toHaveBeenCalled();
  });

  it("answers 401 when signed out", async () => {
    m.requireOwnerContext.mockResolvedValue(NextResponse.json({ error: "signed out" }, { status: 401 }));
    expect((await PUT(put())).status).toBe(401);
  });

  it("refuses another workspace's id", async () => {
    const response = await PUT(put({ ...BODY, workspaceId: "ws-2" }));
    expect(response.status).toBe(409);
    expect((await response.json()).code).toBe("WORKSPACE_CHANGED");
    expect(m.workspaceUpdate).not.toHaveBeenCalled();
  });

  it("answers the paused refusal for a paused workspace", async () => {
    m.requireOwnerContext.mockResolvedValue({
      ...CONTEXT,
      workspace: { ...CONTEXT.workspace, pausedAt: new Date("2026-12-01T00:00:00Z"), pausedReason: "Unpaid invoice." },
    });
    const response = await PUT(put());
    expect(response.status).toBe(403);
    expect((await response.json()).code).toBe("WORKSPACE_PAUSED");
    expect(m.workspaceUpdate).not.toHaveBeenCalled();
  });

  it("is limited to 20 saves in 10 minutes", async () => {
    await PUT(put());
    expect(m.checkRateLimit).toHaveBeenCalledWith({ userId: "user-1", route: "auto-fill/settings", limit: 20, windowMs: 10 * 60 * 1000 });
    m.checkRateLimit.mockResolvedValue({ allowed: false, retryAfterSeconds: 30 });
    m.workspaceUpdate.mockClear();
    expect((await PUT(put())).status).toBe(429);
    expect(m.workspaceUpdate).not.toHaveBeenCalled();
  });
});

describe("PUT /api/auto-fill, the picture posts alone", () => {
  const flip = (picturePosts: unknown, more: object = {}) => PUT(put({ workspaceId: "ws-1", picturePosts, ...more }));
  const written = () => m.workspaceUpdate.mock.calls.map(([call]) => call);
  const STARTER = {
    ...CONTEXT,
    workspace: { ...CONTEXT.workspace, billingExempt: false, plan: "starter", planStatus: "active", trialEndsAt: null, currentPeriodEnd: new Date(Date.now() + 86_400_000) },
  };

  it("writes the switch, and a color when one is sent, and nothing else", async () => {
    expect((await flip(true, { brandColor: "#0a5c8a" })).status).toBe(200);
    expect((await flip(true, { brandColor: null })).status).toBe(200);
    expect((await flip(false)).status).toBe(200);
    expect(written()).toEqual([
      { where: { id: "ws-1" }, data: { autoFillPicturePosts: true, brandColor: "#0a5c8a" } },
      { where: { id: "ws-1" }, data: { autoFillPicturePosts: true, brandColor: null } },
      { where: { id: "ws-1" }, data: { autoFillPicturePosts: false } },
    ]);
  });

  it("writes a color sent alone and nothing else: with auto-fill stopped, no posting times and no plan for it", async () => {
    vi.stubEnv("BILLING_ENABLED", "true");
    m.requireOwnerContext.mockResolvedValue(STARTER);
    m.workspaceFindUnique.mockResolvedValue(row({ autoFillEnabledAt: new Date(), autoFillUserId: "user-9", postingSlots: null }));
    m.isWorkspaceOwner.mockResolvedValue(false);
    for (const brandColor of ["#0a5c8a", null]) {
      const saved = await PUT(put({ workspaceId: "ws-1", brandColor }));
      expect(await saved.json()).toMatchObject({ stoppedBecauseOwnerLeft: true });
    }
    expect(written().map(({ data }) => data)).toEqual([{ brandColor: "#0a5c8a" }, { brandColor: null }]);
  });

  it("leaves weekly auto-fill off when another tab switched it off, and answers so", async () => {
    m.workspaceFindUnique.mockResolvedValue(row({ autoFillUserId: "user-1" }));
    for (const on of [false, true]) expect(await (await flip(on)).json()).toMatchObject({ enabled: false });
    for (const { data } of written()) expect(Object.keys(data)).toEqual(["autoFillPicturePosts"]);
  });

  it("does not restart it for an owner who left, or make the caller its owner", async () => {
    m.workspaceFindUnique.mockResolvedValue(row({ autoFillEnabledAt: new Date(), autoFillUserId: "user-9" }));
    m.isWorkspaceOwner.mockResolvedValue(false);
    for (const on of [false, true]) expect(await (await flip(on)).json()).toMatchObject({ stoppedBecauseOwnerLeft: true });
    for (const { data } of written()) expect(data).not.toHaveProperty("autoFillUserId");
  });

  it("needs no posting times", async () => {
    m.workspaceFindUnique.mockResolvedValue(row({ autoFillEnabledAt: new Date(), autoFillUserId: "user-1", postingSlots: null }));
    for (const on of [false, true]) expect((await flip(on)).status).toBe(200);
  });

  it("on a plan without auto-fill can be turned off, not on", async () => {
    vi.stubEnv("BILLING_ENABLED", "true");
    m.requireOwnerContext.mockResolvedValue(STARTER);
    m.workspaceFindUnique.mockResolvedValue(row({ autoFillEnabledAt: new Date(), autoFillUserId: "user-1", autoFillPicturePosts: true }));
    const refused = await flip(true);
    expect(refused.status).toBe(403);
    expect((await refused.json()).code).toBe(PLAN_FEATURE_CODE);
    expect(m.workspaceUpdate).not.toHaveBeenCalled();
    expect((await flip(false)).status).toBe(200);
  });

  it("refuses wrong types, and a body with neither switch", async () => {
    const error = async (response: Response) => ({ status: response.status, error: (await response.json()).error });
    expect(await error(await flip("yes"))).toEqual({ status: 400, error: "Send picturePosts as true or false." });
    expect(await error(await flip(true, { brandColor: "red" }))).toEqual({ status: 400, error: "That color couldn't be read. Choose it again." });
    expect(await error(await PUT(put({ workspaceId: "ws-1", brandColor: "red" })))).toEqual({ status: 400, error: "That color couldn't be read. Choose it again." });
    expect(await error(await PUT(put({ workspaceId: "ws-1" })))).toEqual({
      status: 400,
      error: "Send enabled and includeChildren as true or false.",
    });
    expect(m.workspaceUpdate).not.toHaveBeenCalled();
  });

  it("is refused for another workspace, a paused one, a member and too many tries, as the card's save is", async () => {
    expect((await flip(true, { workspaceId: "ws-2" })).status).toBe(409);
    m.checkRateLimit.mockResolvedValueOnce({ allowed: false, retryAfterSeconds: 30 });
    expect((await flip(true)).status).toBe(429);
    m.requireOwnerContext.mockResolvedValueOnce({ ...CONTEXT, workspace: { ...CONTEXT.workspace, pausedAt: new Date(), pausedReason: "Unpaid" } });
    expect((await flip(true)).status).toBe(403);
    m.requireOwnerContext.mockResolvedValueOnce(NextResponse.json({ error: ROLE_CHANGED_MESSAGE }, { status: 403 }));
    expect((await flip(true)).status).toBe(403);
    expect(m.workspaceUpdate).not.toHaveBeenCalled();
  });
});
