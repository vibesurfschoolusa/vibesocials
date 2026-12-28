/**
 * Shared LLM provider config for caption / review AI routes.
 *
 * Prefer SpaceXAI (xAI OpenAI-compatible API) via XAI_API_KEY; fall back to
 * OPENAI_API_KEY for deployments that still use OpenAI only.
 */

export type LlmProvider = "xai" | "openai";

export type LlmConfig = {
  /**
   * Which backend `resolveLlmConfig` picked. Provider-specific request
   * parameters (see `reasoningParams`) key off this - never infer the provider
   * from `providerLabel` (display text) or `baseUrl`.
   */
  provider: LlmProvider;
  apiKey: string;
  baseUrl: string;
  /**
   * The model that writes what people read: captions, Improve, Adapt and
   * review replies (server/ai/writingModel.ts). It takes text and images. Null
   * for xAI, whose text and vision models write.
   */
  writingModel: string | null;
  /** Chat-completions model id for short text tasks, and the writing model's stand-in. */
  textModel: string;
  /** Vision-capable model when the request includes an image_url. */
  visionModel: string;
  providerLabel: string;
};

/**
 * R118-AI: the OpenAI models used when OPENAI_WRITING_MODEL, OPENAI_TEXT_MODEL
 * and OPENAI_VISION_MODEL are unset. Moving to another model is a change here
 * only, since chatCompletionSettings picks the request settings each model takes.
 *
 * gpt-6.1-terra writes since 2026-12-27, on the owner's yes. In a blind test a
 * small model of gpt-6-luna's class wrote 14 to 16 of 60 posts a business could
 * publish unchanged, and a strong one 52 to 56. $1.00 in and $5.00 out per
 * million tokens: about half a cent a photo caption.
 *
 * gpt-6-luna since 2026-12-14, on the owner's yes: OpenAI shuts gpt-4o and
 * gpt-4o-mini down on 2027-01-14 and names gpt-6-luna as the replacement for
 * both. It takes text and images. It is a reasoning model, so it gets
 * max_completion_tokens, and effort "none" (OPENAI_NO_REASONING_MODEL) keeps
 * captions fast. It costs less per call than gpt-4o.
 */
export const DEFAULT_OPENAI_MODELS = { writing: "gpt-6.1-terra", text: "gpt-6-luna", vision: "gpt-6-luna" } as const;

/**
 * Resolve which OpenAI-compatible backend to call. Returns null when no key
 * is configured (callers map that to a 500 with a clear message).
 */
export function resolveLlmConfig(): LlmConfig | null {
  const xai = process.env.XAI_API_KEY?.trim();
  if (xai) {
    return {
      provider: "xai",
      apiKey: xai,
      baseUrl: "https://api.x.ai/v1",
      writingModel: null,
      textModel: process.env.XAI_TEXT_MODEL?.trim() || "grok-4.5",
      visionModel: process.env.XAI_VISION_MODEL?.trim() || "grok-4.5",
      providerLabel: "SpaceXAI",
    };
  }

  const openai = process.env.OPENAI_API_KEY?.trim();
  if (openai) {
    return {
      provider: "openai",
      apiKey: openai,
      baseUrl: "https://api.openai.com/v1",
      writingModel: process.env.OPENAI_WRITING_MODEL?.trim() || DEFAULT_OPENAI_MODELS.writing,
      textModel: process.env.OPENAI_TEXT_MODEL?.trim() || DEFAULT_OPENAI_MODELS.text,
      visionModel: process.env.OPENAI_VISION_MODEL?.trim() || DEFAULT_OPENAI_MODELS.vision,
      providerLabel: "OpenAI",
    };
  }

  return null;
}

/** Which of LlmConfig's models a request went to. */
export type LlmModelKind = "writing" | "text" | "vision";

/**
 * R115-C: the setting that chose a model, for the operator's notice when the
 * provider does not know it. Mirrors resolveLlmConfig's names.
 */
export function llmModelSetting(provider: LlmProvider, kind: LlmModelKind): string {
  return `${provider === "xai" ? "XAI" : "OPENAI"}_${kind.toUpperCase()}_MODEL`;
}

/**
 * xAI reasoning models that accept `reasoning_effort` ("low" | "medium" |
 * "high", default "high"): grok-4.5, grok-4.6, grok-4.7 and dated/suffixed ids
 * such as `grok-4.5-fast`. Deliberately a narrow allowlist - the
 * `...-non-reasoning` variants and older models do not take the parameter.
 */
const XAI_REASONING_EFFORT_MODEL = /^grok-4\.(5|6|7)(\b|-)/;

/**
 * 2026-11-01 scale audit (W6): grok-4.5 is a reasoning model whose effort
 * defaults to "high" and whose reasoning tokens are billed. These are
 * one-line caption / reply tasks, so ask for "low". Spread the result into the
 * chat-completions body, passing the model id that is actually being sent.
 *
 * `reasoning_effort` is xAI-only: OpenAI models such as gpt-4o-mini reject an
 * unknown parameter with a 400, so this returns `{}` for every other provider.
 */
export function reasoningParams(
  provider: string,
  model: string,
): { reasoning_effort?: "low" } {
  if (provider === "xai" && XAI_REASONING_EFFORT_MODEL.test(model)) {
    return { reasoning_effort: "low" };
  }
  return {};
}

/**
 * R118-AI: OpenAI's reasoning models: the o-series (o1, o3, o4-mini...) and
 * GPT-5 onwards (gpt-5.4-mini, gpt-6-luna, gpt-6.1-terra...). Chat Completions
 * documents max_tokens as "not compatible with o-series models" (use
 * max_completion_tokens, which also counts the reasoning tokens) and says
 * parameter support differs for newer reasoning models, so they get no
 * temperature: the model's default is always accepted. Anything else at
 * OpenAI (gpt-4o, gpt-4o-mini, gpt-4.1...) is a classic model. A fine-tuned
 * id (ft:<base>:<org>:<name>:<id>) is read by its base model.
 *
 * Decided by name, with no list of exceptions: the pages read for R118 name
 * none. A model whose name puts it on the wrong path is refused with a 400
 * unsupported_parameter / unsupported_value, which reaches the operator as the
 * ai-provider notice naming the model and its setting (aiModelRefused).
 */
const OPENAI_REASONING_MODEL = /^(?:ft:)?(?:o\d+|gpt-[5-9])(?:[.:-]|$)/;

/**
 * R118-AI: what a reasoning model may spend thinking before it writes. These
 * are one-paragraph tasks at low effort; a cap the reasoning used up would end
 * the answer empty (finish_reason "length"), which the routes treat as a
 * failure. Tokens are billed as used, not as capped, and a longer run would
 * meet the 20-second provider timeout (aiGuards.ts) first.
 */
export const REASONING_ROOM_TOKENS = 2_000;

/**
 * gpt-6-luna and gpt-6.1-terra (and their dated or fine-tuned ids) are sent
 * effort "none". Measured live on 2026-12-14: at "low" a gpt-6-luna photo
 * caption took 17-18 s, against the 20 s provider timeout, while a photo
 * description took 3 s. Both model pages list none, low, medium, high, xhigh
 * and max, and OpenAI's reasoning guide gives "none" to latency-critical
 * tasks. Other reasoning models keep "low": not every one takes "none".
 */
const OPENAI_NO_REASONING_MODEL = /^(?:ft:)?gpt-6(?:-luna|\.1-terra)(?:[.:-]|$)/;

/**
 * R118-AI: the length and sampling settings of one chat-completions request,
 * spread into its body next to `model` and `messages`. The ONE place that
 * decides them per provider and model, so a route says what it wants (how
 * random, how long an answer) and never which parameter names a model takes.
 *  - an OpenAI reasoning model: max_completion_tokens (the answer plus
 *    REASONING_ROOM_TOKENS) and reasoning_effort "low" ("none" for the
 *    default models, OPENAI_NO_REASONING_MODEL); no temperature;
 *  - a classic OpenAI model, and every xAI model: temperature and max_tokens,
 *    plus xAI's low effort where reasoningParams says so (unchanged).
 */
export function chatCompletionSettings(
  provider: LlmProvider,
  model: string,
  wanted: { temperature: number; maxTokens: number },
): { temperature?: number; max_tokens?: number; max_completion_tokens?: number; reasoning_effort?: "low" | "none" } {
  if (provider === "openai" && OPENAI_REASONING_MODEL.test(model)) {
    return {
      max_completion_tokens: wanted.maxTokens + REASONING_ROOM_TOKENS,
      reasoning_effort: OPENAI_NO_REASONING_MODEL.test(model) ? "none" : "low",
    };
  }
  return { temperature: wanted.temperature, max_tokens: wanted.maxTokens, ...reasoningParams(provider, model) };
}

export const LLM_NOT_CONFIGURED_MESSAGE =
  "AI is not configured. Set XAI_API_KEY (preferred) or OPENAI_API_KEY.";
