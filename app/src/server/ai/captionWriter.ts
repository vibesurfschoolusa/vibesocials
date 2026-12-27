import { AI_PROVIDER_TIMEOUT_MS } from "@/lib/aiGuards";
import { writtenLanguageRule } from "@/lib/aiLanguage";
import { NO_INVENTED_FACTS_RULE } from "@/lib/aiTextRules";
import { workspaceBrandVoicePrompt } from "@/lib/brandVoice";
import { RECENT_CAPTIONS_LIMIT, captionVarietyBlock, cleanRecentCaptions } from "@/lib/captionVariety";
import { prisma } from "@/lib/db";
import { withoutHashtagSigns } from "@/lib/hashtags";
import { chatCompletionSettings, resolveLlmConfig } from "@/lib/llm";
import { truncateUtf16AtWord } from "@/lib/truncate";
import { aiProviderRefusedUs } from "@/server/notifications/operatorNotice";

/**
 * P2: captions to differ from. Cancelled posts count too: the aim is that
 * the AI stops repeating its own openings, and a cancelled or rejected
 * caption was still written in this workspace (often by the AI). This also
 * keeps the read on the (workspaceId, createdAt, id) index. R96-L: read for
 * a description too, whose language they decide.
 */
export async function readRecentCaptions(workspaceId: string): Promise<string[]> {
  const recentRows = await prisma.postJob
    .findMany({
      where: { workspaceId, baseCaption: { not: null } },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: RECENT_CAPTIONS_LIMIT,
      select: { baseCaption: true },
    })
    .catch((error: unknown) => {
      // Variety is a nicety: a failed read must not cost the person their caption.
      console.error("[Auto Caption] Could not read recent captions", error);
      return [];
    });
  return cleanRecentCaptions(recentRows.map((row) => row.baseCaption));
}

export type CaptionMedia =
  | { kind: "photo"; imageUrl: string }
  /** The photos of one post, in its order. */
  | { kind: "photos"; imageUrls: string[] }
  | { kind: "video"; frames: string[] };

export interface WriteCaptionInput {
  llm: NonNullable<ReturnType<typeof resolveLlmConfig>>;
  workspace: Parameters<typeof workspaceBrandVoicePrompt>[0] & { companyWebsite: string | null };
  media: CaptionMedia;
  /** Already cleaned (cleanRecentCaptions). */
  recentCaptions: string[];
  /** Already cleaned (cleanAvoidCaptions). */
  avoidCaptions: string[];
  /** R96-L: whether the business has captions of its own, which decide the language. */
  hasOwnCaptions: boolean;
  platform?: string;
  tone?: string;
  maxLength?: number;
  language?: string;
  timeoutMs?: number;
}

export type WriteCaptionResult =
  | { ok: true; caption: string; model: string; modelKind: "vision" | "text" }
  | {
      ok: false;
      reason: "provider_refused" | "failed" | "empty";
      status?: number;
      errorData?: unknown;
      model: string;
      modelKind: "vision" | "text";
    };

type ChatMessage = {
  role: string;
  content: string | Array<{ type: string; text?: string; image_url?: { url: string } }>;
};

/**
 * One caption from the AI provider, shared by the Create page's route and the
 * weekly auto-fill so both write with the same prompt. A timeout is thrown as
 * fetch throws it (callers use isAiTimeoutError).
 */
export async function writeCaption(input: WriteCaptionInput): Promise<WriteCaptionResult> {
  const { llm, workspace, media, platform, tone, maxLength, language } = input;
  const varietyBlock = captionVarietyBlock(input.recentCaptions, input.avoidCaptions);

  const isImage = media.kind !== "video";
  const mediaKind =
    media.kind === "photos" ? `post with ${media.imageUrls.length} photos` : isImage ? "photo" : "video";
  // A video with frames is shown to the vision model; one without is captioned
  // by the text model from the prompt alone (the old behaviour).
  const videoFrames = media.kind === "video" ? media.frames : [];
  const modelKind = isImage || videoFrames.length > 0 ? "vision" : "text";
  const model = modelKind === "vision" ? llm.visionModel : llm.textModel;

  const brandPieces: string[] = [];
  // R124-A: the publish footer (lib/captionFooter.ts) adds the website, so a
  // caption that names it shows it twice (on YouTube, in the title).
  let footerRule = "";
  if (workspace.companyWebsite?.trim()) {
    brandPieces.push(`Brand website: ${workspace.companyWebsite.trim()}`);
    footerRule =
      '\n- Do NOT write the website address. The post adds it on its own line at the end. You may say things like "book online".';
  }

  const platformText = platform ? `Target platform: ${platform}.` : "";
  // The caller's own workspace only, never the request body (brief 15).
  // P1: only where the plan includes the brand voice.
  const voiceBlock = workspaceBrandVoicePrompt(workspace);
  // R96-L: the business's own captions in this prompt decide the language;
  // otherwise the browser's language the page sent (lib/aiLanguage.ts).
  const languageText = writtenLanguageRule("caption", input.hasOwnCaptions, language);
  // Neither composer sends a tone, so the generic default would contradict a
  // saved voice on every request.
  const toneText = tone
    ? `Preferred tone: ${tone}.`
    : voiceBlock
      ? "Tone: follow the brand voice in the instructions."
      : "Tone: friendly, energetic, and on-brand for a local business.";

  const lengthText =
    typeof maxLength === "number" && maxLength > 0
      ? `The caption must be at most ${maxLength} characters.`
      : "Keep the caption short (1-2 sentences, max ~150 characters).";

  const systemPrompt = `You are a social media expert creating short, engaging captions for photos and videos.
Your captions must:
- Be plain text only with NO hashtags
- Be engaging and call-to-action oriented
- Be suitable for platforms like Instagram, TikTok, YouTube, LinkedIn, X, and Facebook
- Feel professional yet approachable
- Optionally include emojis, but don't overdo it
${brandPieces.length > 0 ? `\nBrand context:\n${brandPieces.join("\n")}` : ""}

IMPORTANT:
- Do NOT include hashtags.
- Do NOT include any meta-commentary or instructions.${footerRule}
- ${NO_INVENTED_FACTS_RULE}
- Return ONLY the caption text.${voiceBlock}`;

  const baseUserPrompt = `Create a social media caption for a ${mediaKind} for this business.
${platformText}
${languageText}
${toneText}
${lengthText}`.trim() + varietyBlock;

  let messages: ChatMessage[];

  if (media.kind === "photo") {
    messages = [
      { role: "system", content: systemPrompt },
      {
        role: "user",
        content: [
          {
            type: "text",
            text: baseUserPrompt,
          },
          {
            type: "image_url",
            image_url: {
              url: media.imageUrl,
            },
          },
        ],
      },
    ];
  } else if (media.kind === "photos") {
    messages = [
      { role: "system", content: systemPrompt },
      {
        role: "user",
        content: [
          {
            type: "text",
            text: `${baseUserPrompt}

The images are the post's ${media.imageUrls.length} photos, in order. Write one caption that fits them all together; do not describe them one by one.`,
          },
          ...media.imageUrls.map((url) => ({ type: "image_url", image_url: { url } })),
        ],
      },
    ];
  } else if (videoFrames.length > 0) {
    messages = [
      { role: "system", content: systemPrompt },
      {
        role: "user",
        content: [
          {
            type: "text",
            text: `${baseUserPrompt}

The images are ${videoFrames.length} still frames from the video, in order. Write a caption that fits what the video shows, including any words that appear on screen.`,
          },
          ...videoFrames.map((url) => ({ type: "image_url", image_url: { url } })),
        ],
      },
    ];
  } else {
    messages = [
      { role: "system", content: systemPrompt },
      {
        role: "user",
        content: `${baseUserPrompt}

The media is a short social media video. You do not have direct access to the video frames; create a caption that would fit typical content from this business.`,
      },
    ];
  }

  // bare-fetch-ok: AI provider call, headers and body bounded by its own AbortSignal.timeout.
  const llmResponse = await fetch(`${llm.baseUrl}/chat/completions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${llm.apiKey}`,
    },
    body: JSON.stringify({
      model,
      messages,
      ...chatCompletionSettings(llm.provider, model, { temperature: 0.8, maxTokens: 150 }),
    }),
    signal: AbortSignal.timeout(input.timeoutMs ?? AI_PROVIDER_TIMEOUT_MS),
  });

  if (!llmResponse.ok) {
    const errorData = await llmResponse.json().catch(() => ({}));
    console.error(`[Auto Caption] ${llm.providerLabel} API error:`, errorData);
    // R82-OP: our key, credits or quota: ours to fix; the caller tells the person and the operator.
    const refused = aiProviderRefusedUs(llmResponse.status, errorData);
    return {
      ok: false,
      reason: refused ? "provider_refused" : "failed",
      status: llmResponse.status,
      errorData,
      model,
      modelKind,
    };
  }

  const llmData = await llmResponse.json();
  let caption = llmData.choices?.[0]?.message?.content?.trim() ?? "";

  caption = withoutHashtagSigns(caption).trim();

  if (typeof maxLength === "number" && maxLength > 0 && caption.length > maxLength) {
    // R67: whole graphemes at a word end, never past the bound in units.
    caption = truncateUtf16AtWord(caption, maxLength).trim();
  }

  if (!caption) {
    console.error(`[Auto Caption] ${llm.providerLabel} returned an empty caption`);
    return { ok: false, reason: "empty", model, modelKind };
  }

  return { ok: true, caption, model, modelKind };
}
