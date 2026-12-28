import { NextResponse } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  requireOwnerContext: vi.fn(),
  checkRateLimit: vi.fn(),
  findWorkspace: vi.fn(),
  businessName: vi.fn(),
  writePicturePosts: vi.fn(),
  loadPictureStyle: vi.fn(),
  drawPicture: vi.fn(),
  notify: vi.fn(),
}));

// Nothing here may write: any other use of the database throws.
vi.mock("@/lib/db", () => ({ prisma: { workspace: { findUnique: m.findWorkspace } } }));
vi.mock("@/lib/workspace", () => ({ requireOwnerContext: m.requireOwnerContext }));
vi.mock("@/lib/rateLimit", () => ({ checkRateLimit: m.checkRateLimit }));
vi.mock("@/server/businessName", () => ({ readBusinessName: m.businessName }));
vi.mock("@/lib/llm", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/llm")>()),
  resolveLlmConfig: () => ({ provider: "openai", providerLabel: "OpenAI" }),
}));
vi.mock("@/server/ai/picturePostWriter", () => ({ writePicturePosts: m.writePicturePosts }));
vi.mock("@/server/pictures/picturePost", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/pictures/picturePost")>()),
  loadPictureStyle: m.loadPictureStyle,
  drawPicture: m.drawPicture,
}));
vi.mock("@/server/notifications/operatorNotice", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/notifications/operatorNotice")>()),
  notifyOperatorAfterResponse: m.notify,
}));

import { PLAN_FEATURE_CODE } from "@/lib/planFeatures";
import { ROLE_CHANGED_MESSAGE } from "@/lib/workspaceChanged";

import { maxDuration, POST } from "./route";

const CONTEXT = { user: { id: "user-1" }, workspace: { id: "ws-1", name: "FixIt", pausedAt: null, pausedReason: null }, role: "owner" as const };
const ROW = { name: "FixIt", logoUrl: "https://logo", brandColor: "#0a5c8a" };
const STYLE = { name: "FixIt", color: "#0a5c8a", logo: null };
const TEXT = { kind: "tip", words: "Secret words", detail: "Secret detail", caption: "Secret caption", look: "solid" };
const FAILED = "The AI couldn't write examples. Try again.";

const post = (body: unknown = { workspaceId: "ws-1" }) =>
  POST(new Request("http://localhost/api/auto-fill/picture-examples", { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body) }));
const answer = async (response: Response) => ({ status: response.status, body: await response.json() });
const redraw = (texts: unknown, color: unknown = "#d32f2f") => post({ workspaceId: "ws-1", color, texts });
const nothingDone = () => {
  expect(m.writePicturePosts).not.toHaveBeenCalled();
  expect(m.drawPicture).not.toHaveBeenCalled();
};
let logged: string;

beforeEach(() => {
  for (const mock of Object.values(m)) mock.mockReset();
  vi.stubEnv("BILLING_ENABLED", "");
  m.requireOwnerContext.mockResolvedValue(CONTEXT);
  m.checkRateLimit.mockResolvedValue({ allowed: true });
  m.findWorkspace.mockResolvedValue(ROW);
  m.businessName.mockResolvedValue("FixIt");
  m.writePicturePosts.mockResolvedValue({ ok: true, texts: [TEXT] });
  m.loadPictureStyle.mockResolvedValue(STYLE);
  m.drawPicture.mockResolvedValue(Buffer.from("jpeg"));
  m.notify.mockResolvedValue(undefined);
  logged = "";
  for (const level of ["log", "warn", "error"] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      logged += `${args.map((arg) => (arg instanceof Error ? arg.message : JSON.stringify(arg))).join(" ")}\n`;
    });
  }
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("POST /api/auto-fill/picture-examples", () => {
  it("writes up to three, draws them and stores nothing", async () => {
    expect(await answer(await post())).toEqual({
      status: 200,
      body: { color: "#0a5c8a", pictures: [{ image: `data:image/jpeg;base64,${Buffer.from("jpeg").toString("base64")}`, ...TEXT }] },
    });
    expect(m.checkRateLimit).toHaveBeenCalledWith({ userId: "user-1", route: "auto-fill/picture-examples", limit: 10, windowMs: 60 * 60 * 1000, failClosed: true });
    expect(m.writePicturePosts).toHaveBeenCalledWith({ workspaceId: "ws-1", wanted: 3, route: "/api/auto-fill/picture-examples" });
    expect(m.findWorkspace.mock.calls[0][0].where).toEqual({ id: "ws-1" });
    expect(m.loadPictureStyle).toHaveBeenCalledWith(ROW);
    // The website 18 seconds, two models of 45 and two of 30.
    expect(maxDuration).toBeGreaterThan(168);
    expect(logged).not.toContain("Secret");
  });

  it("signs them with the name customers know", async () => {
    m.findWorkspace.mockResolvedValue({ ...ROW, name: "Ana's workspace" });
    m.businessName.mockResolvedValue("FixIt Bikes");
    await post();
    expect(m.businessName).toHaveBeenCalledWith({ id: "ws-1", name: "Ana's workspace" });
    expect(m.loadPictureStyle).toHaveBeenLastCalledWith({ ...ROW, name: "FixIt Bikes" });
  });

  it("says what the owner hasn't added, for new examples and for another drawing", async () => {
    const missing = async (response: Promise<Response>) => (await answer(await response)).body.missing;
    m.findWorkspace.mockResolvedValue({ ...ROW, logoUrl: null });
    expect(await missing(post())).toBe("logo");
    m.loadPictureStyle.mockResolvedValue({ ...STYLE, name: "" });
    expect(await missing(post())).toBe("logo_and_name");
    expect(await missing(redraw([TEXT]))).toBe("logo_and_name");
    // A saved logo alone shows whose picture it is, and one that couldn't be read just now is still added.
    m.findWorkspace.mockResolvedValue(ROW);
    expect((await answer(await post())).body).not.toHaveProperty("missing");
  });

  it("only draws texts it is sent, in the color on the page", async () => {
    expect((await redraw([TEXT, TEXT, { ...TEXT, detail: "" }])).status).toBe(200);
    expect(m.writePicturePosts).not.toHaveBeenCalled();
    expect(m.drawPicture).toHaveBeenCalledTimes(3);
    expect(m.checkRateLimit).toHaveBeenCalledWith({ userId: "user-1", route: "auto-fill/picture-drawings", limit: 60, windowMs: 10 * 60 * 1000 });
    expect(m.loadPictureStyle).toHaveBeenLastCalledWith({ ...ROW, brandColor: "#d32f2f" });
    await redraw([TEXT], null);
    expect(m.loadPictureStyle).toHaveBeenLastCalledWith({ ...ROW, brandColor: null });
  });

  it.each<[string, unknown]>([
    ["no list", "x"],
    ["an empty list", []],
    ["four texts", [TEXT, TEXT, TEXT, TEXT]],
    ["an unknown kind", [{ ...TEXT, kind: "offer" }]],
    ["an unknown look", [{ ...TEXT, look: "dark" }]],
    ["no words", [{ ...TEXT, words: "" }]],
    ["long words", [{ ...TEXT, words: "word ".repeat(15) }]],
    ["a long detail", [{ ...TEXT, detail: "word ".repeat(23) }]],
    ["a long caption", [{ ...TEXT, caption: "word ".repeat(45) }]],
    ["letters that can't be drawn", [{ ...TEXT, words: "Γειά" }]],
    ["no object", [null]],
  ])("refuses to draw %s", async (_, texts) => {
    expect((await redraw(texts)).status).toBe(400);
    expect(m.checkRateLimit).not.toHaveBeenCalled();
    nothingDone();
  });

  it("refuses a color that is none", async () => {
    for (const color of ["red", "#FFF", 5]) expect((await post({ workspaceId: "ws-1", color })).status).toBe(400);
    nothingDone();
  });

  it("a member, or someone signed out, is refused first", async () => {
    m.requireOwnerContext.mockResolvedValue(NextResponse.json({ error: ROLE_CHANGED_MESSAGE }, { status: 403 }));
    expect(await answer(await post("not json"))).toEqual({ status: 403, body: { error: ROLE_CHANGED_MESSAGE } });
    nothingDone();
  });

  it("refuses a body that is not JSON, another workspace's page, a paused workspace and a plan without auto-fill", async () => {
    expect((await post("not json")).status).toBe(400);
    expect(await answer(await post({ workspaceId: "ws-2" }))).toMatchObject({ status: 409, body: { code: "WORKSPACE_CHANGED" } });
    m.requireOwnerContext.mockResolvedValue({ ...CONTEXT, workspace: { ...CONTEXT.workspace, pausedAt: new Date(), pausedReason: "Unpaid" } });
    expect(await answer(await post())).toMatchObject({ status: 403, body: { code: "WORKSPACE_PAUSED" } });
    expect(m.checkRateLimit).not.toHaveBeenCalled();
    vi.stubEnv("BILLING_ENABLED", "true");
    const starter = { billingExempt: false, plan: "starter", planStatus: "active", trialEndsAt: null, currentPeriodEnd: new Date(Date.now() + 86_400_000) };
    m.requireOwnerContext.mockResolvedValue({ ...CONTEXT, workspace: { ...CONTEXT.workspace, ...starter } });
    expect(await answer(await post())).toMatchObject({ status: 403, body: { code: PLAN_FEATURE_CODE } });
    nothingDone();
  });

  it("stops at the limit, and when the limit can't be checked", async () => {
    m.checkRateLimit.mockResolvedValue({ allowed: false, retryAfterSeconds: 60 });
    expect((await post()).status).toBe(429);
    expect((await redraw([TEXT])).status).toBe(429);
    m.checkRateLimit.mockResolvedValue({ allowed: false, unavailable: true });
    expect((await post()).status).toBe(503);
    nothingDone();
  });

  it.each([
    ["no_source", "The app doesn't know enough about your business yet. Write a few lines in About your business, then try again."],
    ["nothing_to_say", "There isn't enough to go on yet. Add a few facts to About your business, then try again."],
    ["language", "The app can't draw your language's letters yet, so it can't make picture posts for you."],
  ])("says what to do when there is %s", async (reason, error) => {
    m.writePicturePosts.mockResolvedValue({ ok: false, reason });
    expect(await answer(await post())).toEqual({ status: 422, body: { error } });
    expect(m.drawPicture).not.toHaveBeenCalled();
  });

  it("says when the AI budget is spent, or can't be read", async () => {
    m.writePicturePosts.mockResolvedValue({ ok: false, reason: "ai_budget", quota: { allowed: false, retryAfterSeconds: 60, budget: "workspace" } });
    expect(await answer(await post())).toMatchObject({ status: 429, body: { code: "AI_WORKSPACE_DAILY_LIMIT" } });
    m.writePicturePosts.mockResolvedValue({ ok: false, reason: "ai_budget", quota: { allowed: false, unavailable: true } });
    expect((await post()).status).toBe(503);
  });

  it("the AI refusing us tells the operator, and says it is on our side", async () => {
    m.writePicturePosts.mockResolvedValue({
      ok: false, reason: "ai_unavailable", refused: true, status: 404,
      errorData: { error: { code: "model_not_found", message: "no such model" } }, model: "text", modelKind: "text",
    });
    expect(await answer(await post())).toEqual({
      status: 503,
      body: { error: "The AI can't write picture posts right now. This is on our side. Try again later." },
    });
    const [kind, , lines] = m.notify.mock.calls[0] as [string, string, string[]];
    expect(kind).toBe("ai-provider");
    expect(lines.join(" ")).toContain("/api/auto-fill/picture-examples");
    expect(lines.join(" ")).toContain("OPENAI_TEXT_MODEL");
  });

  it("anything else is one sentence", async () => {
    m.writePicturePosts.mockResolvedValue({ ok: false, reason: "ai_unavailable" });
    expect(await answer(await post())).toEqual({ status: 500, body: { error: FAILED } });
    m.writePicturePosts.mockRejectedValue(new Error("Secret"));
    expect(await answer(await post())).toEqual({ status: 500, body: { error: FAILED } });
    m.drawPicture.mockRejectedValue(new Error("Secret"));
    expect(await answer(await redraw([TEXT]))).toEqual({ status: 500, body: { error: "Couldn't draw the pictures. Try again." } });
    expect(m.notify).not.toHaveBeenCalled();
    expect(logged).not.toContain("Secret");
  });
});
