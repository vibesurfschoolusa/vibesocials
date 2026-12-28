import { afterEach, describe, expect, it, vi } from "vitest";

import {
  DEFAULT_OPENAI_MODELS,
  REASONING_ROOM_TOKENS,
  chatCompletionSettings,
  llmModelSetting,
  reasoningParams,
  resolveLlmConfig,
} from "./llm";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("resolveLlmConfig", () => {
  it("prefers XAI_API_KEY (SpaceXAI)", () => {
    vi.stubEnv("XAI_API_KEY", "xai-key");
    vi.stubEnv("OPENAI_API_KEY", "openai-key");
    const cfg = resolveLlmConfig();
    expect(cfg?.provider).toBe("xai");
    expect(cfg?.providerLabel).toBe("SpaceXAI");
    expect(cfg?.baseUrl).toBe("https://api.x.ai/v1");
    expect(cfg?.apiKey).toBe("xai-key");
  });

  it("falls back to OPENAI_API_KEY", () => {
    vi.stubEnv("XAI_API_KEY", "");
    vi.stubEnv("OPENAI_API_KEY", "openai-key");
    const cfg = resolveLlmConfig();
    expect(cfg?.provider).toBe("openai");
    expect(cfg?.providerLabel).toBe("OpenAI");
    expect(cfg?.baseUrl).toBe("https://api.openai.com/v1");
  });

  // 27 Dec 2026: what people read is written by a stronger model than the one
  // that describes photos and ranks them.
  it("OpenAI has a writing model of its own, and OPENAI_WRITING_MODEL changes it", () => {
    vi.stubEnv("XAI_API_KEY", "");
    vi.stubEnv("OPENAI_API_KEY", "openai-key");
    vi.stubEnv("OPENAI_WRITING_MODEL", "");
    expect(resolveLlmConfig()?.writingModel).toBe("gpt-6.1-terra");
    vi.stubEnv("OPENAI_WRITING_MODEL", " gpt-6-luna ");
    expect(resolveLlmConfig()?.writingModel).toBe("gpt-6-luna");
  });

  it("xAI has none: its text and vision models write", () => {
    vi.stubEnv("XAI_API_KEY", "xai-key");
    vi.stubEnv("OPENAI_WRITING_MODEL", "gpt-6.1-terra");
    expect(resolveLlmConfig()?.writingModel).toBeNull();
  });

  it("returns null when no key is set", () => {
    vi.stubEnv("XAI_API_KEY", "");
    vi.stubEnv("OPENAI_API_KEY", "");
    expect(resolveLlmConfig()).toBeNull();
  });
});

// 2026-11-01 scale audit (W6): grok-4.5 is a reasoning model that bills
// reasoning tokens at the default "high" effort. `reasoning_effort` is an
// xAI-only parameter — OpenAI models such as gpt-4o-mini reject it.
describe("reasoningParams", () => {
  it("asks xAI's grok-4.5 / 4.6 / 4.7 for low reasoning effort", () => {
    expect(reasoningParams("xai", "grok-4.5")).toEqual({ reasoning_effort: "low" });
    expect(reasoningParams("xai", "grok-4.6")).toEqual({ reasoning_effort: "low" });
    expect(reasoningParams("xai", "grok-4.7")).toEqual({ reasoning_effort: "low" });
    expect(reasoningParams("xai", "grok-4.5-fast")).toEqual({ reasoning_effort: "low" });
  });

  it("sends nothing for xAI models that do not take the parameter", () => {
    expect(reasoningParams("xai", "grok-4.20-0309-non-reasoning")).toEqual({});
    expect(reasoningParams("xai", "grok-4.50")).toEqual({});
    expect(reasoningParams("xai", "grok-3")).toEqual({});
  });

  it("never sends it to OpenAI, even for a model id that matches the xAI pattern", () => {
    expect(reasoningParams("openai", "gpt-4o-mini")).toEqual({});
    expect(reasoningParams("openai", "gpt-4o")).toEqual({});
    expect(reasoningParams("openai", "grok-4.5")).toEqual({});
  });
});

// R118-AI: OpenAI retires gpt-4o and gpt-4o-mini on 14 Jan 2027; their
// replacements are reasoning models. One place decides the request settings
// per model, so a reasoning model gets what OpenAI documents for it and a
// classic model keeps what it always got.
describe("chatCompletionSettings", () => {
  it("an OpenAI reasoning model: max_completion_tokens with room to reason, low effort, no temperature or max_tokens", () => {
    for (const model of ["gpt-5.4-mini", "gpt-5", "o4-mini", "o3"]) {
      expect(chatCompletionSettings("openai", model, { temperature: 0.8, maxTokens: 150 }), model).toEqual({
        max_completion_tokens: 150 + REASONING_ROOM_TOKENS,
        reasoning_effort: "low",
      });
    }
  });

  // Measured live on 2026-12-14: at "low", gpt-6-luna took 17-18 s for a
  // photo caption, against the 20 s provider timeout. Its model page lists
  // effort "none", which OpenAI's reasoning guide gives to latency-critical tasks.
  // gpt-6.1-terra's page lists "none" too (read 2026-12-27).
  it("gpt-6-luna and gpt-6.1-terra: no reasoning (effort none), max_completion_tokens, no temperature or max_tokens", () => {
    for (const model of ["gpt-6-luna", "gpt-6-luna-2026-11-01", "gpt-6.1-terra", "gpt-6.1-terra-2026-12-01", "ft:gpt-6.1-terra:acme::1"]) {
      expect(chatCompletionSettings("openai", model, { temperature: 0.8, maxTokens: 150 }), model).toEqual({
        max_completion_tokens: 150 + REASONING_ROOM_TOKENS,
        reasoning_effort: "none",
      });
    }
  });

  it("a classic OpenAI model: temperature and max_tokens, exactly as before", () => {
    for (const model of ["gpt-4o-mini", "gpt-4o", "gpt-4.1-mini", "grok-4.5"]) {
      expect(chatCompletionSettings("openai", model, { temperature: 0.3, maxTokens: 200 }), model).toEqual({
        temperature: 0.3,
        max_tokens: 200,
      });
    }
  });

  // Fix round 1: a fine-tuned id (ft:<base>:<org>:<name>:<id>) takes its base model's path.
  it("a fine-tuned OpenAI model: its base model's settings", () => {
    expect(chatCompletionSettings("openai", "ft:gpt-4o-mini-2024-07-18:acme::abc123", { temperature: 0.8, maxTokens: 150 })).toEqual({
      temperature: 0.8,
      max_tokens: 150,
    });
    expect(chatCompletionSettings("openai", "ft:gpt-6-luna:acme:captions:abc123", { temperature: 0.8, maxTokens: 150 })).toEqual({
      max_completion_tokens: 150 + REASONING_ROOM_TOKENS,
      reasoning_effort: "none",
    });
    expect(chatCompletionSettings("openai", "ft:o4-mini-2025-04-16:acme::abc123", { temperature: 0.8, maxTokens: 150 })).toEqual({
      max_completion_tokens: 150 + REASONING_ROOM_TOKENS,
      reasoning_effort: "low",
    });
  });

  it("xAI: temperature and max_tokens, with low effort for its reasoning models, exactly as before", () => {
    expect(chatCompletionSettings("xai", "grok-4.5", { temperature: 0.7, maxTokens: 200 })).toEqual({
      temperature: 0.7,
      max_tokens: 200,
      reasoning_effort: "low",
    });
    expect(chatCompletionSettings("xai", "grok-4.20-0309-non-reasoning", { temperature: 0.7, maxTokens: 200 })).toEqual({
      temperature: 0.7,
      max_tokens: 200,
    });
    // An OpenAI-looking id at xAI is not an OpenAI model.
    expect(chatCompletionSettings("xai", "gpt-6-luna", { temperature: 0.7, maxTokens: 200 })).toEqual({
      temperature: 0.7,
      max_tokens: 200,
    });
  });
});

describe("the OpenAI default models", () => {
  it("are the one constant pair resolveLlmConfig falls back to", () => {
    vi.stubEnv("XAI_API_KEY", "");
    vi.stubEnv("OPENAI_API_KEY", "openai-key");
    vi.stubEnv("OPENAI_TEXT_MODEL", "");
    vi.stubEnv("OPENAI_VISION_MODEL", "");
    const cfg = resolveLlmConfig();
    expect(cfg?.textModel).toBe(DEFAULT_OPENAI_MODELS.text);
    expect(cfg?.visionModel).toBe(DEFAULT_OPENAI_MODELS.vision);
  });

  // gpt-4o and gpt-4o-mini shut down on 2027-01-14; OpenAI names gpt-6-luna
  // as the replacement for both, and it takes text and images.
  it("are gpt-6-luna for text and for a photo or video frames, and gpt-6.1-terra for what people read", () => {
    expect(DEFAULT_OPENAI_MODELS).toEqual({ writing: "gpt-6.1-terra", text: "gpt-6-luna", vision: "gpt-6-luna" });
  });

  it("go on the reasoning path with no reasoning: max_completion_tokens with room, effort none, no temperature", () => {
    for (const model of Object.values(DEFAULT_OPENAI_MODELS)) {
      expect(chatCompletionSettings("openai", model, { temperature: 0.8, maxTokens: 150 })).toEqual({
        max_completion_tokens: 150 + REASONING_ROOM_TOKENS,
        reasoning_effort: "none",
      });
    }
  });
});

describe("llmModelSetting", () => {
  it("names the setting behind each model", () => {
    expect(llmModelSetting("openai", "writing")).toBe("OPENAI_WRITING_MODEL");
    expect(llmModelSetting("openai", "text")).toBe("OPENAI_TEXT_MODEL");
    expect(llmModelSetting("openai", "vision")).toBe("OPENAI_VISION_MODEL");
    expect(llmModelSetting("xai", "text")).toBe("XAI_TEXT_MODEL");
    expect(llmModelSetting("xai", "vision")).toBe("XAI_VISION_MODEL");
  });
});
