import { AI_PROVIDER_TIMEOUT_MS } from "@/lib/aiGuards";
import { chatCompletionSettings, llmModelSetting, type LlmConfig, type LlmModelKind } from "@/lib/llm";
import {
  aiModelRefused,
  aiProviderNotice,
  aiProviderRefusedUs,
  notifyOperatorAfterResponse,
} from "@/server/notifications/operatorNotice";

export interface WritingRequest {
  llm: LlmConfig;
  /** Starts each log line: "[Auto Caption]". */
  logLabel: string;
  /** The route or job, for the operator's notice. */
  route: string;
  /** The chat messages, sent as they are. */
  messages: readonly unknown[];
  /** Whether the messages hold a photo or video frames: the stand-in must then be the vision model. */
  hasImages: boolean;
  temperature: number;
  maxTokens: number;
  /** For each model asked. */
  timeoutMs?: number;
}

type Asked = { model: string; modelKind: LlmModelKind };

export type WritingResult = Asked &
  (
    | { ok: true; /** Trimmed; "" when the model wrote nothing. */ text: string }
    | { ok: false; status: number; errorData: unknown; /** Ours to fix (aiProviderRefusedUs). */ refused: boolean }
  );

/**
 * One text people will read, from the writing model; where that model can't
 * write it, from the stand-in (the text model, or the vision model when there
 * are images). So a model that is new to our key, renamed, overloaded or slow
 * costs quality for a while, never the text. The second request is not counted
 * against the AI budgets: the person asked once. A stand-in's timeout or lost
 * connection is thrown as fetch throws it.
 */
export async function askWritingModel(request: WritingRequest): Promise<WritingResult> {
  const { llm } = request;
  const standIn: Asked = request.hasImages
    ? { model: llm.visionModel, modelKind: "vision" }
    : { model: llm.textModel, modelKind: "text" };
  if (!llm.writingModel) return ask(request, standIn);
  const writer: Asked = { model: llm.writingModel, modelKind: "writing" };
  if (writer.model === standIn.model) return ask(request, writer);

  let first: WritingResult | null = null;
  try {
    first = await ask(request, writer);
    if (first.ok ? first.text : refusesEveryModel(first)) return first;
  } catch (error) {
    // Out of time, or no connection.
    console.error(`${request.logLabel} ${writer.model} did not answer`, error);
  }

  const second = await ask(request, standIn);
  if (second.ok && first && !first.ok && first.refused) {
    // Its own kind: people get their text, so these must never use up the
    // hour's and the day's notices of an AI that stopped for everyone.
    await notifyOperatorAfterResponse(
      "ai-writing-model",
      ...aiProviderNotice(request.route, llm.providerLabel, first.status, {
        setting: llmModelSetting(llm.provider, writer.modelKind),
        value: writer.model,
        standIn: standIn.model,
      }),
    );
  }
  return second;
}

/** Our key, our credits or our quota: the same for every model, so asking another is a wasted wait. */
function refusesEveryModel(answer: { status: number; errorData: unknown; refused: boolean }): boolean {
  return answer.refused && answer.status !== 403 && !aiModelRefused(answer.status, answer.errorData);
}

async function ask(request: WritingRequest, asked: Asked): Promise<WritingResult> {
  const { llm, logLabel, messages, temperature, maxTokens } = request;
  // bare-fetch-ok: AI provider call, headers and body bounded by its own AbortSignal.timeout.
  const response = await fetch(`${llm.baseUrl}/chat/completions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${llm.apiKey}`,
    },
    body: JSON.stringify({
      model: asked.model,
      messages,
      ...chatCompletionSettings(llm.provider, asked.model, { temperature, maxTokens }),
    }),
    signal: AbortSignal.timeout(request.timeoutMs ?? AI_PROVIDER_TIMEOUT_MS),
  });

  if (!response.ok) {
    const errorData: unknown = await response.json().catch(() => ({}));
    console.error(`${logLabel} ${llm.providerLabel} API error (${asked.model}):`, errorData);
    return { ok: false, status: response.status, errorData, refused: aiProviderRefusedUs(response.status, errorData), ...asked };
  }

  const data = (await response.json()) as { choices?: Array<{ message?: { content?: unknown } }> };
  const content = data.choices?.[0]?.message?.content;
  const text = typeof content === "string" ? content.trim() : "";
  if (!text) console.error(`${logLabel} ${llm.providerLabel} returned an empty text (${asked.model})`);
  return { ok: true, text, ...asked };
}
