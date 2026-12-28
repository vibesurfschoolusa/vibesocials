import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { notifyMock } = vi.hoisted(() => ({ notifyMock: vi.fn() }));
vi.mock("@/server/notifications/operatorNotice", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/notifications/operatorNotice")>()),
  notifyOperatorAfterResponse: notifyMock,
}));

import { AI_PROVIDER_TIMEOUT_MS, isAiTimeoutError } from "@/lib/aiGuards";
import type { LlmConfig } from "@/lib/llm";

import { askWritingModel, type WritingRequest } from "./writingModel";

const llm: LlmConfig = {
  provider: "openai",
  providerLabel: "OpenAI",
  baseUrl: "https://llm.test/v1",
  apiKey: "k",
  writingModel: "gpt-6.1-terra",
  textModel: "fast-text",
  visionModel: "fast-vision",
};

function request(over: Partial<WritingRequest> = {}): WritingRequest {
  return {
    llm,
    logLabel: "[Test]",
    route: "/api/test",
    messages: [{ role: "user", content: "Write it." }],
    hasImages: false,
    temperature: 0.8,
    maxTokens: 150,
    ...over,
  };
}

const answer = (content: string | null) =>
  new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200 });
const refusal = (status: number, error: Record<string, unknown>) =>
  new Response(JSON.stringify({ error }), { status });
const timeout = () => new DOMException("The operation timed out.", "TimeoutError");

let fetchMock: ReturnType<typeof vi.fn>;
const modelsAsked = () =>
  fetchMock.mock.calls.map((call) => (JSON.parse((call[1] as RequestInit).body as string) as { model: string }).model);

beforeEach(() => {
  notifyMock.mockReset();
  notifyMock.mockResolvedValue(undefined);
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("askWritingModel", () => {
  it("asks the writing model, with the settings it takes, and returns its text", async () => {
    fetchMock.mockResolvedValue(answer("  Small waves today.  "));

    const result = await askWritingModel(request());

    expect(result).toEqual({ ok: true, text: "Small waves today.", model: "gpt-6.1-terra", modelKind: "writing" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://llm.test/v1/chat/completions");
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer k");
    const body = JSON.parse(init.body as string);
    expect(body).toMatchObject({ model: "gpt-6.1-terra", messages: [{ role: "user", content: "Write it." }], reasoning_effort: "none" });
    expect(body).not.toHaveProperty("temperature");
    expect(notifyMock).not.toHaveBeenCalled();
  });

  it.each([
    [false, "fast-text", "text"],
    [true, "fast-vision", "vision"],
  ])("without a writing model (xAI), images %s: the provider's own model, asked once", async (hasImages, model, modelKind) => {
    fetchMock.mockImplementation(async () => refusal(500, { message: "overloaded" }));

    const result = await askWritingModel(request({ llm: { ...llm, provider: "xai", writingModel: null }, hasImages }));

    expect(modelsAsked()).toEqual([model]);
    expect(result).toMatchObject({ ok: false, status: 500, refused: false, model, modelKind });
  });

  it("asks once when the writing model is the stand-in itself", async () => {
    fetchMock.mockImplementation(async () => refusal(500, { message: "overloaded" }));

    await askWritingModel(request({ llm: { ...llm, writingModel: "fast-text" } }));

    expect(modelsAsked()).toEqual(["fast-text"]);
  });

  // The model is new to this key: whatever OpenAI says about it, people still get their text.
  it.each([
    ["404, no such model", 404, { message: "The model `gpt-6.1-terra` does not exist or you do not have access to it.", code: "model_not_found" }],
    ["403, the project may not use it", 403, { message: "Project `proj_1` does not have access to model `gpt-6.1-terra`", code: "model_not_found" }],
    ["403, the organisation is not verified", 403, { message: "Your organization must be verified to use the model `gpt-6.1-terra`." }],
    ["400, a setting it does not take", 400, { message: "Unsupported value: 'reasoning_effort'", code: "unsupported_value" }],
  ])("%s: the stand-in writes it and the operator is told which setting to change", async (_name, status, error) => {
    fetchMock.mockResolvedValueOnce(refusal(status, error)).mockResolvedValueOnce(answer("Written anyway."));

    const result = await askWritingModel(request({ hasImages: true }));

    expect(modelsAsked()).toEqual(["gpt-6.1-terra", "fast-vision"]);
    expect(result).toEqual({ ok: true, text: "Written anyway.", model: "fast-vision", modelKind: "vision" });
    expect(notifyMock).toHaveBeenCalledTimes(1);
    const [kind, , lines] = notifyMock.mock.calls[0] as [string, string, string[]];
    // Its own kind: four of these a day must not use up the notices of a day the AI stops for everyone.
    expect(kind).toBe("ai-writing-model");
    const text = lines.join(" ");
    expect(text).toContain("/api/test");
    expect(text).toContain("gpt-6.1-terra");
    expect(text).toContain("OPENAI_WRITING_MODEL");
    expect(text).toContain("fast-vision writes meanwhile");
    expect(text).not.toContain("Customers read that AI is unavailable");
  });

  it.each([
    ["a rate limit", () => refusal(429, { message: "Rate limit reached for gpt-6.1-terra on tokens per min (TPM)", code: "rate_limit_exceeded" })],
    ["an overloaded server", () => refusal(503, { message: "The server is overloaded" })],
    ["an empty answer", () => answer("   ")],
    ["an answer without text", () => answer(null)],
  ])("%s: the stand-in writes it, and the operator is not told", async (_name, first) => {
    fetchMock.mockResolvedValueOnce(first()).mockResolvedValueOnce(answer("Written anyway."));

    const result = await askWritingModel(request());

    expect(modelsAsked()).toEqual(["gpt-6.1-terra", "fast-text"]);
    expect(result).toMatchObject({ ok: true, text: "Written anyway.", modelKind: "text" });
    expect(notifyMock).not.toHaveBeenCalled();
  });

  it.each([
    ["no answer in time", () => timeout()],
    ["no connection", () => new TypeError("fetch failed")],
  ])("%s: the stand-in writes it", async (_name, error) => {
    fetchMock.mockRejectedValueOnce(error()).mockResolvedValueOnce(answer("Written anyway."));

    await expect(askWritingModel(request())).resolves.toMatchObject({ ok: true, text: "Written anyway." });
    expect(notifyMock).not.toHaveBeenCalled();
  });

  // The key, the credits and the quota are the same for both models.
  it.each([
    ["401, our key", 401, { message: "Incorrect API key provided" }],
    ["402, our credits", 402, { message: "Insufficient credits" }],
    ["429 for the quota", 429, { message: "You exceeded your current quota", code: "insufficient_quota" }],
  ])("%s: asked once, and refused", async (_name, status, error) => {
    fetchMock.mockImplementation(async () => refusal(status, error));

    const result = await askWritingModel(request());

    expect(modelsAsked()).toEqual(["gpt-6.1-terra"]);
    expect(result).toMatchObject({ ok: false, status, refused: true, model: "gpt-6.1-terra", modelKind: "writing" });
    // The route tells the person and the operator, as before.
    expect(notifyMock).not.toHaveBeenCalled();
  });

  it("both refused: the stand-in's refusal is the answer, for the route to report", async () => {
    fetchMock.mockImplementation(async () => refusal(403, { message: "Country, region, or territory not supported" }));

    const result = await askWritingModel(request());

    expect(modelsAsked()).toEqual(["gpt-6.1-terra", "fast-text"]);
    expect(result).toMatchObject({ ok: false, status: 403, refused: true, model: "fast-text", modelKind: "text" });
    expect(notifyMock).not.toHaveBeenCalled();
  });

  it("both empty: an empty text, which the route calls a failure", async () => {
    fetchMock.mockImplementation(async () => answer(""));

    await expect(askWritingModel(request())).resolves.toEqual({ ok: true, text: "", model: "fast-text", modelKind: "text" });
  });

  it("both out of time: the timeout is thrown, as one fetch throws it", async () => {
    fetchMock.mockImplementation(async () => {
      throw timeout();
    });

    const failure = await askWritingModel(request()).then(
      () => null,
      (error: unknown) => error,
    );
    expect(isAiTimeoutError(failure)).toBe(true);
  });

  it.each([
    ["the usual limit", undefined, AI_PROVIDER_TIMEOUT_MS],
    ["the caller's own (auto-fill)", 60_000, 60_000],
  ])("gives each model %s", async (_name, timeoutMs, expected) => {
    const limits = vi.spyOn(AbortSignal, "timeout");
    fetchMock.mockRejectedValueOnce(timeout()).mockResolvedValueOnce(answer("Written anyway."));

    await askWritingModel(request({ timeoutMs }));

    expect(limits.mock.calls.map(([ms]) => ms)).toEqual([expected, expected]);
  });

  it("logs the provider's error, never the text that was sent", async () => {
    fetchMock.mockResolvedValueOnce(refusal(500, { message: "overloaded" })).mockResolvedValueOnce(answer("Fine."));

    await askWritingModel(request({ messages: [{ role: "user", content: "secret harbour" }] }));

    const logged = JSON.stringify([...vi.mocked(console.error).mock.calls, ...vi.mocked(console.warn).mock.calls]);
    expect(logged).toContain("[Test]");
    expect(logged).toContain("overloaded");
    expect(logged).not.toContain("secret harbour");
  });
});
