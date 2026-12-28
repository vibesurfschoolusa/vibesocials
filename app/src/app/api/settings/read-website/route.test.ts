import { NextResponse } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  requireOwnerContext: vi.fn(),
  checkRateLimit: vi.fn(),
  checkWorkspaceAiQuota: vi.fn(),
  readWebsite: vi.fn(),
  draftBusinessFacts: vi.fn(),
  notify: vi.fn(),
  resolveLlmConfig: vi.fn(),
  /** What ran, in order. */
  order: [] as string[],
}));

// Nothing here may write: any use of the database throws.
vi.mock("@/lib/db", () => ({
  prisma: new Proxy({}, { get: (_target, name) => { throw new Error(`the route used the database: ${String(name)}`); } }),
}));
vi.mock("@/lib/workspace", () => ({ requireOwnerContext: m.requireOwnerContext }));
vi.mock("@/lib/rateLimit", () => ({ checkRateLimit: m.checkRateLimit }));
vi.mock("@/lib/aiGuards", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/aiGuards")>()),
  checkWorkspaceAiQuota: m.checkWorkspaceAiQuota,
}));
vi.mock("@/lib/llm", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/llm")>()),
  resolveLlmConfig: m.resolveLlmConfig,
}));
vi.mock("@/server/website/readWebsite", () => ({ readWebsite: m.readWebsite }));
vi.mock("@/server/ai/businessFactsWriter", () => ({ draftBusinessFacts: m.draftBusinessFacts }));
vi.mock("@/server/notifications/operatorNotice", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/notifications/operatorNotice")>()),
  notifyOperatorAfterResponse: m.notify,
}));

import { ROLE_CHANGED_MESSAGE } from "@/lib/workspaceChanged";

import { maxDuration, POST } from "./route";

const CONTEXT = { user: { id: "user-1" }, workspace: { id: "ws-1", name: "Boise Plumbing", pausedAt: null, pausedReason: null }, role: "owner" as const };
const LLM = { provider: "openai", providerLabel: "OpenAI", apiKey: "k", baseUrl: "https://llm.test/v1", writingModel: "writer", textModel: "text", visionModel: "vision" };
const PAGES = [
  { address: "https://boise.example/", text: "Secret title\nSecret words" },
  { address: "https://boise.example/faq", text: "More" },
];
const FAILED = "The AI couldn't write this. Try again, or type a few lines yourself.";

const post = (body: unknown = { workspaceId: "ws-1", website: "boise.example" }) =>
  POST(new Request("http://localhost/api/settings/read-website", { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body) }));
const answer = async (response: Response) => ({ status: response.status, body: await response.json() });
const nothingSpent = () => {
  expect(m.readWebsite).not.toHaveBeenCalled();
  expect(m.checkWorkspaceAiQuota).not.toHaveBeenCalled();
  expect(m.draftBusinessFacts).not.toHaveBeenCalled();
};
let logged: string;

beforeEach(() => {
  for (const mock of Object.values(m)) if (typeof mock === "function") mock.mockReset();
  m.order = [];
  const runs = (name: string, value: unknown) => async () => {
    m.order.push(name);
    return value;
  };
  m.requireOwnerContext.mockImplementation(runs("owner", CONTEXT));
  m.checkRateLimit.mockImplementation(runs("limit", { allowed: true }));
  m.resolveLlmConfig.mockReturnValue(LLM);
  m.readWebsite.mockImplementation(runs("read", { ok: true, host: "boise.example", pages: PAGES }));
  m.checkWorkspaceAiQuota.mockImplementation(runs("budget", { allowed: true }));
  m.draftBusinessFacts.mockImplementation(runs("draft", { ok: true, facts: "We fix leaks.", model: "writer", modelKind: "writing" }));
  m.notify.mockResolvedValue(undefined);
  logged = "";
  for (const level of ["log", "info", "warn", "error"] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      logged += `${args.map((arg) => (arg instanceof Error ? arg.message : JSON.stringify(arg))).join(" ")}\n`;
    });
  }
});
afterEach(() => vi.restoreAllMocks());

describe("POST /api/settings/read-website", () => {
  it("reads the site, then spends one AI call, and answers the draft without saving it", async () => {
    expect(await answer(await post())).toEqual({ status: 200, body: { facts: "We fix leaks.", host: "boise.example", pages: 2 } });
    expect(m.order).toEqual(["owner", "limit", "read", "budget", "draft"]);
    expect(m.checkRateLimit).toHaveBeenCalledWith({ userId: "user-1", route: "settings/read-website", limit: 10, windowMs: 60 * 60 * 1000, failClosed: true });
    expect(m.readWebsite).toHaveBeenCalledWith({ ok: true, url: "https://boise.example/", host: "boise.example", schemeTyped: false });
    expect(m.checkWorkspaceAiQuota).toHaveBeenCalledWith("ws-1");
    expect(m.draftBusinessFacts).toHaveBeenCalledWith({
      llm: LLM,
      route: "/api/settings/read-website",
      businessName: "Boise Plumbing",
      host: "boise.example",
      pages: PAGES,
      timeoutMs: 18_000,
    });
    expect(maxDuration).toBe(60);
  });

  it("logs counts only: no words, title or address of the site", async () => {
    await post();
    m.readWebsite.mockResolvedValue({ ok: false, reason: "refused" });
    await post();
    m.readWebsite.mockRejectedValue(new TypeError("boom"));
    await post();
    expect(logged).toContain("pages");
    expect(logged).toContain("refused");
    expect(logged).not.toMatch(/Secret|boise|fix leaks/);
  });

  it("a member, or someone signed out, is refused first", async () => {
    m.requireOwnerContext.mockResolvedValue(NextResponse.json({ error: ROLE_CHANGED_MESSAGE }, { status: 403 }));
    expect(await answer(await post("not json"))).toEqual({ status: 403, body: { error: ROLE_CHANGED_MESSAGE } });
    nothingSpent();
  });

  it("refuses a body that is not JSON, another workspace's page and a paused workspace", async () => {
    expect((await post("not json")).status).toBe(400);
    expect(await answer(await post({ workspaceId: "ws-2", website: "boise.example" }))).toMatchObject({ status: 409, body: { code: "WORKSPACE_CHANGED" } });
    m.requireOwnerContext.mockResolvedValue({ ...CONTEXT, workspace: { ...CONTEXT.workspace, pausedAt: new Date(), pausedReason: "Unpaid" } });
    expect((await post()).status).toBeGreaterThanOrEqual(400);
    expect(m.checkRateLimit).not.toHaveBeenCalled();
    nothingSpent();
  });

  it("a bad address costs no try", async () => {
    expect(await answer(await post({ workspaceId: "ws-1", website: "http://127.0.0.1" }))).toEqual({
      status: 400,
      body: { error: "That doesn't look like a website address. Use one like www.example.com." },
    });
    expect((await post({ workspaceId: "ws-1" })).status).toBe(400);
    expect(m.checkRateLimit).not.toHaveBeenCalled();
    nothingSpent();
  });

  it("stops at the limit, and when the limit can't be checked", async () => {
    m.checkRateLimit.mockResolvedValue({ allowed: false, retryAfterSeconds: 60 });
    expect((await post()).status).toBe(429);
    m.checkRateLimit.mockResolvedValue({ allowed: false, unavailable: true });
    expect((await post()).status).toBe(503);
    nothingSpent();
  });

  it("opens no website when no AI is set up", async () => {
    m.resolveLlmConfig.mockReturnValue(null);
    expect(await answer(await post())).toEqual({ status: 500, body: { error: FAILED } });
    nothingSpent();
  });

  it.each([
    ["unreachable", "Couldn't open www.boise.example. Check the address, or type a few lines yourself."],
    ["refused", "www.boise.example doesn't let apps read it. Type a few lines yourself."],
    ["empty", "Couldn't find enough about your business on www.boise.example. Type a few lines yourself."],
  ])("a site that is %s costs no AI call", async (reason, error) => {
    m.readWebsite.mockResolvedValue({ ok: false, reason });
    expect(await answer(await post({ workspaceId: "ws-1", website: "www.boise.example" }))).toEqual({ status: 422, body: { error, code: "WEBSITE_UNREADABLE" } });
    expect(m.checkWorkspaceAiQuota).not.toHaveBeenCalled();
    expect(m.draftBusinessFacts).not.toHaveBeenCalled();
  });

  it("a spent AI budget, or one that can't be read, asks no AI", async () => {
    m.checkWorkspaceAiQuota.mockResolvedValue({ allowed: false, retryAfterSeconds: 60, budget: "workspace" });
    expect(await answer(await post())).toMatchObject({ status: 429, body: { code: "AI_WORKSPACE_DAILY_LIMIT" } });
    m.checkWorkspaceAiQuota.mockResolvedValue({ allowed: false, unavailable: true });
    expect((await post()).status).toBe(503);
    expect(m.draftBusinessFacts).not.toHaveBeenCalled();
  });

  it("the AI finding nothing reads as an empty site", async () => {
    m.draftBusinessFacts.mockResolvedValue({ ok: false, reason: "nothing", model: "writer", modelKind: "writing" });
    expect(await answer(await post())).toEqual({
      status: 422,
      body: { error: "Couldn't find enough about your business on boise.example. Type a few lines yourself.", code: "WEBSITE_UNREADABLE" },
    });
  });

  it("the AI refusing us tells the operator, and says it is on our side", async () => {
    m.draftBusinessFacts.mockResolvedValue({
      ok: false,
      reason: "provider_refused",
      status: 404,
      errorData: { error: { code: "model_not_found", message: "no such model" } },
      model: "text",
      modelKind: "text",
    });
    expect(await answer(await post())).toEqual({
      status: 503,
      body: { error: "The AI can't read websites right now. This is on our side. Type a few lines yourself for now." },
    });
    expect(m.notify).toHaveBeenCalledTimes(1);
    const [kind, , lines] = m.notify.mock.calls[0] as [string, string, string[]];
    expect(kind).toBe("ai-provider");
    expect(lines.join(" ")).toContain("/api/settings/read-website");
    expect(lines.join(" ")).toContain("OPENAI_TEXT_MODEL");
  });

  it("anything else, a time out too, is one sentence", async () => {
    m.draftBusinessFacts.mockResolvedValue({ ok: false, reason: "failed", status: 500, model: "text", modelKind: "text" });
    expect(await answer(await post())).toEqual({ status: 500, body: { error: FAILED } });
    m.draftBusinessFacts.mockRejectedValue(new DOMException("timed out", "TimeoutError"));
    expect(await answer(await post())).toEqual({ status: 500, body: { error: FAILED } });
    expect(m.notify).not.toHaveBeenCalled();
  });
});
