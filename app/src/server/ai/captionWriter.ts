import { writtenLanguageRule } from "@/lib/aiLanguage";
import {
  CAPTION_LENGTH_RULE,
  NO_INVENTED_FACTS_RULE,
  SOUNDS_LIKE_A_PERSON_RULE,
  USE_A_BUSINESS_FACT_RULE,
  WEBSITE_LEFT_OUT_RULE,
} from "@/lib/aiTextRules";
import { workspaceBrandVoicePrompt } from "@/lib/brandVoice";
import { businessPrompt, type BusinessFactsSource } from "@/lib/businessFacts";
import { RECENT_CAPTIONS_LIMIT, captionVarietyBlock, cleanRecentCaptions } from "@/lib/captionVariety";
import { prisma } from "@/lib/db";
import { withoutHashtagSigns } from "@/lib/hashtags";
import type { LlmConfig, LlmModelKind } from "@/lib/llm";
import { truncateUtf16AtWord } from "@/lib/truncate";
import { askWritingModel } from "@/server/ai/writingModel";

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
  llm: LlmConfig;
  /** The route or job that asks, for the operator's notice when the model is refused. */
  route: string;
  workspace: Parameters<typeof workspaceBrandVoicePrompt>[0] & BusinessFactsSource;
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
  /** For each model asked (askWritingModel). */
  timeoutMs?: number;
}

export type WriteCaptionResult =
  | { ok: true; caption: string; model: string; modelKind: LlmModelKind }
  | {
      ok: false;
      reason: "provider_refused" | "failed" | "empty";
      status?: number;
      errorData?: unknown;
      model: string;
      modelKind: LlmModelKind;
    };

type ImagePart = { type: "image_url"; image_url: { url: string; detail?: "high" } };
type ChatMessage = {
  role: string;
  content: string | Array<{ type: "text"; text: string } | ImagePart>;
};

/**
 * 27 Dec 2026: OpenAI reads a 12-megapixel photo as about 2,900 tokens at
 * "high" and about 14,000 at the newest models' default, which is dearer and
 * slower and tells a caption nothing more.
 */
function imagePart(llm: LlmConfig, url: string): ImagePart {
  return { type: "image_url", image_url: llm.provider === "openai" ? { url, detail: "high" } : { url } };
}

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
  // A video without frames is captioned from the prompt alone (the old behaviour).
  const videoFrames = media.kind === "video" ? media.frames : [];
  const websiteRule = workspace.companyWebsite?.trim() ? `\n- ${WEBSITE_LEFT_OUT_RULE}` : "";
  const factRule = workspace.businessFacts?.trim() ? `\n- ${USE_A_BUSINESS_FACT_RULE}` : "";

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
      : "Tone: friendly and natural, like the owner talking to a regular customer.";

  const lengthText =
    typeof maxLength === "number" && maxLength > 0
      ? `The caption must be at most ${maxLength} characters.`
      : `Length: ${CAPTION_LENGTH_RULE}.`;

  const systemPrompt = `You write social media posts for a local business. Write the caption for one post.

A good caption should:
- Start with something specific: what the picture shows, or a useful or interesting fact a local customer would stop for${factRule}
- ${SOUNDS_LIKE_A_PERSON_RULE}
- Say one thing well and end when it is said. Ask people to do something only now and then, not in every caption
- Have one or two emojis at most, or none

Rules:
- Plain text only, with NO hashtags.${websiteRule}
- ${NO_INVENTED_FACTS_RULE}
- Do not make up names, stories or results for the people in the picture.
- Return ONLY the caption text.${businessPrompt(workspace)}${voiceBlock}`;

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
          imagePart(llm, media.imageUrl),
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
          ...media.imageUrls.map((url) => imagePart(llm, url)),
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
          ...videoFrames.map((url) => imagePart(llm, url)),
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

  const answer = await askWritingModel({
    llm,
    logLabel: "[Auto Caption]",
    route: input.route,
    messages,
    hasImages: isImage || videoFrames.length > 0,
    temperature: 0.8,
    maxTokens: 150,
    timeoutMs: input.timeoutMs,
  });
  const { model, modelKind } = answer;

  if (!answer.ok) {
    // R82-OP: our key, credits or quota: ours to fix; the caller tells the person and the operator.
    return {
      ok: false,
      reason: answer.refused ? "provider_refused" : "failed",
      status: answer.status,
      errorData: answer.errorData,
      model,
      modelKind,
    };
  }

  let caption = withoutHashtagSigns(answer.text).trim();

  if (typeof maxLength === "number" && maxLength > 0 && caption.length > maxLength) {
    // R67: whole graphemes at a word end, never past the bound in units.
    caption = truncateUtf16AtWord(caption, maxLength).trim();
  }

  if (!caption) return { ok: false, reason: "empty", model, modelKind };

  return { ok: true, caption, model, modelKind };
}
