import type { Platform } from "@prisma/client";
import { NextResponse } from "next/server";
import {
  AI_PROVIDER_TIMEOUT_MS,
  aiInputTooLongResponse,
  aiTimeoutResponse,
  aiWorkspaceLimitResponse,
  checkWorkspaceAiQuota,
  isAiTimeoutError,
} from "@/lib/aiGuards";
import { MAX_CAPTION_CHARS, captionCounter } from "@/lib/captionLimits";
import { workspaceBrandVoicePrompt } from "@/lib/brandVoice";
import { KEEP_CAPTION_LANGUAGE_RULE } from "@/lib/aiLanguage";
import { NO_INVENTED_FACTS_RULE, unwrapWholeQuotes } from "@/lib/aiTextRules";
import { withoutHashtagSigns } from "@/lib/hashtags";
import {
  RECENT_CAPTIONS_LIMIT,
  captionVarietyBlock,
  cleanAvoidCaptions,
  cleanRecentCaptions,
} from "@/lib/captionVariety";
import { prisma } from "@/lib/db";
import { invalidJsonBodyResponse, readJsonObject } from "@/lib/http";
import { LLM_NOT_CONFIGURED_MESSAGE, chatCompletionSettings, llmModelSetting, resolveLlmConfig } from "@/lib/llm";
import { PLATFORM_CAPTION_LIMITS } from "@/lib/platformLimits";
import { ADAPT_MAX_LENGTH_MAX, ADAPT_MAX_LENGTH_MIN } from "@/lib/platformOverrides";
import { PLATFORM_ORDER, platformLabel } from "@/lib/platforms";
import { checkRateLimit } from "@/lib/rateLimit";
import { tooManyTriesResponse } from "@/lib/tooManyTries";
import { limitUncheckedResponse } from "@/lib/limitUnchecked";
import { getWorkspaceContext } from "@/lib/workspace";
import { accessBlockResponse } from "@/lib/workspaceStatus";
import { renderedWorkspaceRefusal } from "@/lib/workspaceChanged";
import { signedOutResponse } from "@/lib/signedOutResponse";
import {
  AI_UNAVAILABLE_MESSAGES,
  aiModelRefused,
  aiProviderNotice,
  aiProviderRefusedUs,
  notifyOperatorAfterResponse,
} from "@/server/notifications/operatorNotice";

export const dynamic = "force-dynamic";

const PROMPT_OUTPUT_RULES = `IMPORTANT: Write ONLY the enhanced caption as plain text without any hashtags. Do NOT include:
- Any meta-commentary
- Explanations or notes
- Just the caption text itself`;

// What suits each platform when "Adapt for {platform}" rewrites a caption.
const PLATFORM_GUIDANCE: Record<Platform, (maxLength: number | undefined) => string> = {
  x: (maxLength) =>
    `One or two short sentences. Must fit ${maxLength ?? PLATFORM_CAPTION_LIMITS.x.charLimit} characters.`,
  instagram: () => "Friendly and personal, a short opening line that works on its own.",
  facebook_page: () => "Friendly and conversational, two to four sentences.",
  linkedin: () => "Professional and plain, two or three sentences, no slang.",
  google_business_profile: () =>
    "What is offered and where, plainly, for someone finding the business on Maps.",
  tiktok: () => "Short, casual, one or two sentences.",
  youtube: () =>
    "The first sentence must work as the video's title; then one or two sentences of description.",
  pinterest: () => "Descriptive, with the words someone would search for.",
};

function adaptSystemPrompt(platform: Platform, maxLength: number | undefined): string {
  const lines = [
    `- Written for ${platformLabel(platform)}: ${PLATFORM_GUIDANCE[platform](maxLength)}`,
    ...(maxLength ? [`- At most ${maxLength} characters`] : []),
    "- Use plain text only with NO hashtags",
    `- ${NO_INVENTED_FACTS_RULE}`,
  ];
  return `You are a social media expert who rewrites a caption so it suits one platform. The caption should be:
${lines.join("\n")}

${PROMPT_OUTPUT_RULES}`;
}

// What a person reads when the AI did not answer, whatever the cause: the
// cause (configuration, the provider's own error) goes to the server log only.
const ENHANCE_FAILED_MESSAGE = "The AI could not improve the caption. Try again.";
const adaptFailedMessage = (platform: Platform) => `Couldn't adapt the caption for ${platformLabel(platform)}. Try again.`;

/**
 * POST /api/posts/enhance-caption - Generate AI-enhanced SEO-optimized caption
 */
export async function POST(request: Request) {
  // Before the caller is checked: a request held open must not act on an old answer (lib/bodyBeforeCaller.guard.test.ts).
  const body = await readJsonObject(request);
  // Set once the request names a platform to adapt for; the catch below reads it.
  let failedMessage = ENHANCE_FAILED_MESSAGE;
  try {
    // 2026-11-01 scale audit (W6): was `getCurrentUser()`. The per-workspace
    // daily AI quota needs a workspace id, so this resolves the workspace
    // context (any member may enhance a caption - composing is member-level).
    // The per-user limit below still keys on the same user id as before.
    const context = await getWorkspaceContext();

    if (!context) {
      return signedOutResponse();
    }
    if (!body) {
      return invalidJsonBodyResponse();
    }
    // R31: the page's workspace, whose AI allowance, brand voice and recent
    // captions this uses; a tab left on another workspace uses none of them.
    // Before the pause check, so such a tab never gets that workspace's pause.
    const workspaceRefusal = renderedWorkspaceRefusal(body.workspaceId, context);
    if (workspaceRefusal) return workspaceRefusal;

    // Pause (2026-11-10): a paused workspace cannot create or move work.
    const blocked = accessBlockResponse(context);
    if (blocked) return blocked;
    const { caption, platform, maxLength } = body;

    // 2026-11-01 scale audit (W6): cap the prompt text BEFORE any limiter
    // counter is spent or the provider is called. R61 pages-a-4 L1: Adapt
    // exists to shorten long captions, so the cap is the caption's own
    // (MAX_CAPTION_CHARS), counted by captionCounter as the page counts it.
    if (typeof caption === "string" && captionCounter(caption).over) {
      return aiInputTooLongResponse({ field: "caption", max: MAX_CAPTION_CHARS });
    }

    // "Adapt for {platform}": both fields optional, checked before any limiter
    // counter is spent.
    if (platform !== undefined && !PLATFORM_ORDER.includes(platform as Platform)) {
      return NextResponse.json({ error: "Unknown platform." }, { status: 400 });
    }
    if (
      maxLength !== undefined &&
      !(
        typeof maxLength === "number" &&
        Number.isInteger(maxLength) &&
        maxLength >= ADAPT_MAX_LENGTH_MIN &&
        maxLength <= ADAPT_MAX_LENGTH_MAX
      )
    ) {
      return NextResponse.json(
        { error: "maxLength must be a whole number from 50 to 10,000." },
        { status: 400 },
      );
    }
    const adaptPlatform = platform as Platform | undefined;
    const adaptMaxLength = maxLength as number | undefined;
    if (adaptPlatform) failedMessage = adaptFailedMessage(adaptPlatform);

    // Fail closed — a limiter outage must not open unlimited LLM spend.
    const rateLimit = await checkRateLimit({
      userId: context.user.id,
      route: "posts/enhance-caption",
      limit: 20,
      windowMs: 5 * 60 * 1000,
      failClosed: true,
    });

    if (rateLimit.unavailable) return limitUncheckedResponse();
    if (!rateLimit.allowed) {
      return tooManyTriesResponse(rateLimit);
    }

    if (!caption || typeof caption !== "string" || !caption.trim()) {
      return NextResponse.json({ error: "Caption is required" }, { status: 400 });
    }

    const llm = resolveLlmConfig();
    if (!llm) {
      console.error(`[Enhance Caption] ${LLM_NOT_CONFIGURED_MESSAGE}`);
      return NextResponse.json({ error: failedMessage }, { status: 500 });
    }

    // 2026-11-01 scale audit (W6): per-workspace daily budget, spent only once
    // the request is valid and a provider is configured.
    const quota = await checkWorkspaceAiQuota(context.workspace.id);
    if (quota.unavailable) return limitUncheckedResponse();
    if (!quota.allowed) {
      return aiWorkspaceLimitResponse(quota.retryAfterSeconds, quota.budget, quota.spentOwner, context.user.id);
    }

    const basePrompt = adaptPlatform
      ? adaptSystemPrompt(adaptPlatform, adaptMaxLength)
      : `You are a social media expert specializing in creating engaging, SEO-optimized captions for social media posts. Your captions should be:
- Short and concise (1-2 sentences, max 150 characters)
- Use plain text only with NO hashtags
- Be engaging and call-to-action oriented
- SEO-friendly with keywords naturally integrated
- Suitable for platforms like Instagram, TikTok, YouTube, and X (Twitter)
- Professional yet approachable tone
- Include emojis where appropriate (but don't overdo it)${
          adaptMaxLength ? `\n- At most ${adaptMaxLength} characters` : ""
        }
- ${NO_INVENTED_FACTS_RULE}

${PROMPT_OUTPUT_RULES}`;
    // After the route's own rules, from the caller's own workspace only (brief 15).
    const systemPrompt = `${basePrompt}${workspaceBrandVoicePrompt(context.workspace)}`;

    // P3: a plain Improve also steers away from the openings of the
    // workspace's recent captions, as auto-caption does. Adapting keeps one
    // caption's meaning for one platform, so it lists nothing.
    const varietyBlock = adaptPlatform ? "" : await recentCaptionsBlock(context.workspace.id, caption);

    // R96-L: a rewrite keeps the caption's own language (lib/aiLanguage.ts).
    const userPrompt = adaptPlatform
      ? `Rewrite this caption for ${platformLabel(adaptPlatform)}:

"${caption.trim()}"

${KEEP_CAPTION_LANGUAGE_RULE}`
      : `Enhance this basic caption into a short, engaging, SEO-optimized social media post:

"${caption.trim()}"

Create an enhanced version that's perfect for social media.
${KEEP_CAPTION_LANGUAGE_RULE}${varietyBlock}`;

    // bare-fetch-ok: AI provider call, headers and body bounded by its own AbortSignal.timeout(AI_PROVIDER_TIMEOUT_MS).
    const llmResponse = await fetch(`${llm.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${llm.apiKey}`,
      },
      body: JSON.stringify({
        model: llm.textModel,
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userPrompt },
        ],
        // Adapted captions may run to a few sentences (LinkedIn, YouTube).
        ...chatCompletionSettings(llm.provider, llm.textModel, { temperature: 0.8, maxTokens: adaptPlatform ? 400 : 150 }),
      }),
      signal: AbortSignal.timeout(AI_PROVIDER_TIMEOUT_MS),
    });

    if (!llmResponse.ok) {
      const errorData = await llmResponse.json().catch(() => ({}));
      console.error(`[Enhance Caption] ${llm.providerLabel} API error:`, errorData);
      // R82-OP: our key, credits or quota: ours to fix, so it says so and the operator hears (after the response).
      if (aiProviderRefusedUs(llmResponse.status, errorData)) {
        await notifyOperatorAfterResponse("ai-provider", ...aiProviderNotice("/api/posts/enhance-caption", llm.providerLabel, llmResponse.status, aiModelRefused(llmResponse.status, errorData) ? { setting: llmModelSetting(llm.provider, "text"), value: llm.textModel } : undefined));
        return NextResponse.json({ error: AI_UNAVAILABLE_MESSAGES.caption }, { status: 503 });
      }
      return NextResponse.json({ error: failedMessage }, { status: 500 });
    }

    const llmData = await llmResponse.json();
    let enhancedCaption = llmData.choices?.[0]?.message?.content?.trim() || "";

    // R124-A: the prompt shows the caption in quote marks, and the model may
    // hand its answer back wrapped in them.
    enhancedCaption = withoutHashtagSigns(unwrapWholeQuotes(enhancedCaption)).trim();

    if (!enhancedCaption) {
      console.error(`[Enhance Caption] ${llm.providerLabel} returned an empty caption`);
      return NextResponse.json({ error: failedMessage }, { status: 500 });
    }

    console.log("[Enhance Caption] Generated successfully", {
      originalLength: caption.length,
      enhancedLength: enhancedCaption.length,
      provider: llm.providerLabel,
    });

    return NextResponse.json({
      enhancedCaption,
    });
  } catch (error: unknown) {
    // Covers the provider fetch and the read of its body (same signal).
    if (isAiTimeoutError(error)) {
      console.error("[Enhance Caption] Provider call timed out");
      return aiTimeoutResponse();
    }
    console.error("[Enhance Caption] Error:", error);
    return NextResponse.json({ error: failedMessage }, { status: 500 });
  }
}

/**
 * The workspace's recent captions as a "differ from" block, leaving out the
 * caption being improved (it may already be a saved post). A failed read
 * gives "": variety must never cost the person their improved caption.
 */
async function recentCaptionsBlock(workspaceId: string, caption: string): Promise<string> {
  const rows = await prisma.postJob
    .findMany({
      where: { workspaceId, baseCaption: { not: null } },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: RECENT_CAPTIONS_LIMIT,
      select: { baseCaption: true },
    })
    .catch((error: unknown) => {
      console.error("[Enhance Caption] Could not read recent captions", error);
      return [];
    });
  const [own] = cleanAvoidCaptions([caption]);
  const ownKey = own?.toLowerCase();
  const recent = cleanRecentCaptions(rows.map((row) => row.baseCaption)).filter(
    (recentCaption) => recentCaption.toLowerCase() !== ownKey,
  );
  return captionVarietyBlock(recent, []);
}

