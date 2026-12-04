import type { Platform } from "@prisma/client";

import { buildCaptionWithFooter, type CaptionFooterUser } from "@/lib/captionFooter";
import { hashtagsIn } from "@/lib/hashtags";
import { instagramFeedCaption, instagramTagsPreviewNote } from "@/lib/instagramCaption";
import { GOOGLE_PHONE_NOTE, looksLikePhoneNumber } from "@/lib/phoneNumber";
import { PLATFORM_ORDER, platformLabel } from "@/lib/platforms";
import { fitPinterestDescription, pinterestCountHint, pinterestDescriptionLength } from "@/lib/pinterestApi";
import { type CaptionUnit, PLATFORM_CAPTION_LIMITS } from "@/lib/platformLimits";
import { truncateGraphemesAtWord, truncateKeepingLinksAtWord, truncateUtf16AtWord } from "@/lib/truncate";
import { removeXMentions } from "@/lib/xMentions";
import { truncateXWeighted, xWeightedLength } from "@/lib/xWeightedLength";
import {
  fitYouTubeDescription,
  youtubeCountHint,
  youtubeDescriptionLength,
  youtubeVideoTitle,
} from "@/lib/youtubeDescription";

// A local grapheme counter, intentionally NOT added to lib/truncate.ts: Phase
// 7's only sanctioned non-UI change is the platformLimits.ts map + the
// xClient/tiktokClient refactors (see platformLimits.ts) — this preview
// helper is UI support, so it keeps its own tiny counting utility rather than
// touching truncate.ts's already-tested contract.
const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
function countGraphemes(text: string): number {
  return [...graphemeSegmenter.segment(text)].length;
}

/**
 * R66 publishing-flow L1: TikTok counts UTF-16 units, so an emoji counts 2 or
 * more and the count runs ahead of what the person sees; say so, as Pinterest's
 * hint does.
 */
function tiktokCountHint(text: string): string | null {
  return text.length > countGraphemes(text) ? "TikTok counts some characters, such as emoji, as 2 or more." : null;
}

/** The text's length in the unit its platform's client cuts by (platformLimits.ts). */
function countIn(unit: CaptionUnit | null, text: string): number {
  if (unit === "xWeight") return xWeightedLength(text);
  if (unit === "codePoint") return pinterestDescriptionLength(text);
  if (unit === "utf16") return text.length;
  return countGraphemes(text);
}

export interface PlatformPreviewInput {
  platform: Platform;
  /** The composer's base caption, before the user's footer is appended. */
  caption: string;
  /**
   * Per-platform caption override, if the user set one for this platform
   * (`perPlatformOverrides`). Mirrors the real posting path's truthiness
   * check EXACTLY — see `server/jobs/inngest-functions.ts`:
   * the override when it is truthy, else the base caption, then
   * `buildCaptionWithFooter(..., workspace, platform)`. That means an empty string is "not set" and falls back
   * to `caption`, but a whitespace-only override IS honored verbatim (odd,
   * but that is what actually gets posted, so the preview must match it).
   */
  override?: string | null;
  /**
   * Footer settings for the posting user. Optional so the preview still
   * renders (minus the footer) when footer data isn't available client-side
   * — see create-post-form.tsx.
   */
  user?: CaptionFooterUser | null;
}

export interface PlatformPreviewResult {
  /**
   * The exact text that will be POSTED to this platform: caption + footer,
   * override applied, and — for a platform whose client truncates (see
   * platformLimits.ts) — cut at a whole word the SAME way that
   * client does. This is the preview-vs-reality contract: render this
   * string, not a re-derived approximation.
   */
  rendered: string;
  /**
   * Length of the full caption + footer text, BEFORE truncation, in the
   * platform's unit (platformLimits.ts): X's weight on X
   * (lib/xWeightedLength.ts), code points on Pinterest, graphemes elsewhere.
   */
  charCount: number;
  /**
   * This platform's client-enforced limit in `charCount`'s unit, or null when
   * it has none. YouTube has none in characters: see `byteLimit`.
   */
  limit: number | null;
  /**
   * Only for a platform cut by UTF-8 bytes (YouTube's description): the full
   * text's size as that client counts it, and its limit. Absent elsewhere.
   */
  byteCount?: number;
  byteLimit?: number;
  /**
   * Why the count runs ahead of the characters a person sees, when one counts
   * as more than one: YouTube (bytes), Pinterest (code points) and TikTok
   * (UTF-16 units) only.
   */
  countHint?: string;
  /**
   * Only on a platform whose card shows its counter's label (YouTube,
   * Pinterest, TikTok; see `unitCountText`): true when the count includes the
   * workspace's footer. YouTube always keeps its footer (captionFooter.ts drops
   * none without a character limit), so this holds over the limit too, where
   * the cut takes the footer; Pinterest's and TikTok's are false once the
   * footer is dropped.
   */
  countIncludesFooter?: boolean;
  /**
   * Instagram only (R88-P item 7): what fitting the hashtags and mentions to
   * Instagram's limits changed in `rendered` ("Hashtags after the 30th are
   * left out."), absent when it changed nothing.
   */
  tagNote?: string;
  /** True when `rendered` is shorter than the full (pre-truncation) text. */
  truncated: boolean;
  /**
   * True when `limit` is set and `charCount` exceeds it (on YouTube, when
   * `byteCount` exceeds `byteLimit`). Equal to `truncated`
   * by construction (every cut returns text that fits unchanged and changes
   * only text that's over budget) — exposed separately so callers can key off either field without
   * re-deriving one from the other.
   */
  willTruncate: boolean;
}

/**
 * "4,812 / 5,000 incl. footer" for a platform whose count is not the
 * characters a person sees: YouTube in bytes, Pinterest in code points (R53),
 * TikTok in UTF-16 units (R66).
 * Null elsewhere, where the card keeps its own line. The caption counter and
 * the preview card both show this, with `countHint` beneath, so they can't differ.
 */
export function unitCountText(preview: PlatformPreviewResult): string | null {
  if (preview.countIncludesFooter === undefined) return null;
  const count = preview.byteCount ?? preview.charCount;
  const limit = preview.byteLimit ?? preview.limit;
  if (limit === null) return null;
  return `${count.toLocaleString("en-US")} / ${limit.toLocaleString("en-US")}${
    preview.countIncludesFooter ? " incl. footer" : ""
  }`;
}

/**
 * Pure computation behind the composer's per-platform live preview (Roadmap
 * Phase 7, spec §7.1). Mirrors EXACTLY what `server/jobs/inngest-functions.ts`
 * does before handing `caption` to a `PlatformClient.publishVideo`:
 * override-or-base -> `buildCaptionWithFooter` -> (platform-specific,
 * possible) whole-word cut via the shared `platformLimits.ts` map.
 *
 * Zero React/DOM dependency, so it is unit-testable without a browser or
 * mocked network calls — see platformPreview.test.ts. The composer's preview
 * component should render `result.rendered` verbatim rather than
 * re-implementing any of this.
 */
/**
 * The caption the publish run hands this platform's client: the override when
 * it is set, else the base caption, with the footer (and, with nothing typed,
 * the footer alone). Before any cut.
 */
function fullCaptionFor(input: PlatformPreviewInput): string {
  const effectiveCaption = input.override ? input.override : input.caption;
  // The platform is passed, as the publish function does, so the footer carries
  // this platform's tracking tags when the workspace has them on.
  const fullCaption = buildCaptionWithFooter(effectiveCaption, input.user ?? {}, input.platform);
  // With nothing typed the footer would follow an empty first line and a blank
  // line. POST /api/posts refuses an empty caption, so no such text is ever
  // sent: the preview shows the footer alone (go-live check 2026-11-11).
  return effectiveCaption.trim() ? fullCaption : fullCaption.replace(/^\n\n/, "");
}

export function buildPlatformPreview(input: PlatformPreviewInput): PlatformPreviewResult {
  const effectiveCaption = input.override ? input.override : input.caption;
  let fullCaption = fullCaptionFor(input);

  // TikTok gets no substitute title for an empty caption (computeTikTokCaption):
  // the preview stays empty, as for every other platform.

  // Mirror the X client (computeTweetText): X refuses API posts that
  // @-mention users, so the X text goes out without them (lib/xMentions.ts).
  if (input.platform === "x") {
    fullCaption = removeXMentions(fullCaption);
  }

  const { charLimit, unit, utf8ByteLimit, ellipsis } = PLATFORM_CAPTION_LIMITS[input.platform];
  if (unit === "utf8Byte" && utf8ByteLimit !== undefined) {
    // R52 platform-clients L1: the description as youtubeClient.ts sends it,
    // angle quotes swapped and cut by bytes, with the client's own function.
    const rendered = fitYouTubeDescription(fullCaption);
    const byteCount = youtubeDescriptionLength(fullCaption);
    const willTruncate = byteCount > utf8ByteLimit;
    const countHint = youtubeCountHint(fullCaption);
    return {
      rendered,
      charCount: countGraphemes(fullCaption),
      limit: null,
      byteCount,
      byteLimit: utf8ByteLimit,
      ...(countHint ? { countHint } : {}),
      countIncludesFooter: buildCaptionWithFooter("", input.user ?? {}, input.platform) !== "",
      truncated: willTruncate,
      willTruncate,
    };
  }
  // Counted in the unit the map names and cut with the client's own function:
  // X by its weight, as computeTweetText does (fix round 1, M5); LinkedIn keeps
  // a link and a word whole at the cut, as computeLinkedInCommentary does; Pinterest by
  // code points with fitPinterestDescription (R53 platform-clients L1); every
  // other platform by graphemes.
  const charCount = countIn(unit, fullCaption);
  let rendered = fullCaption;
  if (charLimit !== null) {
    if (input.platform === "x") rendered = truncateXWeighted(fullCaption, charLimit, ellipsis);
    else if (input.platform === "linkedin") rendered = truncateKeepingLinksAtWord(fullCaption, charLimit, ellipsis);
    else if (input.platform === "pinterest") rendered = fitPinterestDescription(fullCaption);
    // R65: TikTok in UTF-16 units, as computeTikTokCaption cuts.
    else if (unit === "utf16") rendered = truncateUtf16AtWord(fullCaption, charLimit, { ellipsis });
    // At the last whole word, as every client cuts (R62 Instagram, R63 TikTok,
    // R64 Google Business Profile, computeGbpPostSummary).
    else rendered = truncateGraphemesAtWord(fullCaption, charLimit, { ellipsis });
  }
  const cut = rendered;
  // R88-P item 7: Instagram's feed caption as instagramClient.ts sends it, cut
  // and then fitted to 30 hashtags and 20 mentions, with what that changed.
  let tagNote: string | null = null;
  if (input.platform === "instagram") {
    const fitted = instagramFeedCaption(fullCaption);
    rendered = fitted.caption;
    tagNote = instagramTagsPreviewNote(fitted);
  }
  const countHint =
    input.platform === "pinterest"
      ? pinterestCountHint(fullCaption)
      : input.platform === "tiktok"
        ? tiktokCountHint(fullCaption)
        : null;
  // Pinterest's and TikTok's cards show their counter's label (unitCountText):
  // the footer is counted when publishing keeps it, as the counter decides.
  const pinterest =
    input.platform === "pinterest" || input.platform === "tiktok"
      ? {
          countIncludesFooter:
            buildCaptionWithFooter(effectiveCaption, input.user ?? {}, input.platform) !==
            buildCaptionWithFooter(effectiveCaption, {}, input.platform),
        }
      : {};

  return {
    rendered,
    charCount,
    limit: charLimit,
    ...(countHint ? { countHint } : {}),
    ...pinterest,
    ...(tagNote ? { tagNote } : {}),
    truncated: cut !== fullCaption,
    willTruncate: charLimit !== null && charCount > charLimit,
  };
}

/** "X", "X and LinkedIn", "Instagram, X and LinkedIn": platform names in the app's order. */
function namesOf(platforms: readonly Platform[]): string {
  const names = PLATFORM_ORDER.filter((platform) => platforms.includes(platform)).map(platformLabel);
  return names.length <= 1 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/**
 * R88-P item 6: the platforms whose caption will be shortened, in the app's
 * order, by the rule behind the preview's "Will be shortened"
 * ({@link buildPlatformPreview} willTruncate). A Story only publishes no
 * caption, so it is never named. Add many, the Queue's editor and the
 * client's review page read this, as Create's preview does.
 */
export function shortenedPlatforms(input: {
  platforms: readonly Platform[];
  caption: string;
  overrides?: Partial<Record<Platform, string>> | null;
  user?: CaptionFooterUser | null;
  storyOnly?: readonly Platform[];
}): Platform[] {
  return PLATFORM_ORDER.filter(
    (platform) =>
      input.platforms.includes(platform) &&
      !(input.storyOnly ?? []).includes(platform) &&
      buildPlatformPreview({
        platform,
        caption: input.caption,
        override: input.overrides?.[platform] ?? null,
        user: input.user,
      }).willTruncate,
  );
}

/** "Will be shortened for X and Google Business Profile.", or null when none is. */
export function shortenedLine(platforms: readonly Platform[]): string | null {
  return platforms.length > 0 ? `Will be shortened for ${namesOf(platforms)}.` : null;
}

/** The client's review page: "X and Google Business Profile get a shortened version.", or null. */
export function reviewShortenedLine(platforms: readonly Platform[]): string | null {
  if (platforms.length === 0) return null;
  return `${namesOf(platforms)} ${platforms.length === 1 ? "gets" : "get"} a shortened version.`;
}

/**
 * R88-P item 8: Create's line with the title YouTube will get, from the
 * function youtubeClient.ts posts it with: the base caption, else the full
 * caption. Null with nothing to make a title from.
 */
export function youtubeTitleLine(input: Omit<PlatformPreviewInput, "platform"> & { platform?: "youtube" }): string | null {
  const title = youtubeVideoTitle(input.caption, fullCaptionFor({ ...input, platform: "youtube" }));
  return title ? `YouTube title: ${title}` : null;
}

/** YouTube ignores every hashtag on a video that has more than this many (YouTube Help). */
export const YOUTUBE_MAX_HASHTAGS = 60;

/** R88-P item 10: Create's note when the YouTube description would carry more than 60 hashtags, or null. */
export function youtubeHashtagNote(input: Omit<PlatformPreviewInput, "platform"> & { platform?: "youtube" }): string | null {
  const description = buildPlatformPreview({ ...input, platform: "youtube" }).rendered;
  return hashtagsIn(description).length > YOUTUBE_MAX_HASHTAGS
    ? "YouTube ignores every hashtag on a video with more than 60. Use fewer."
    : null;
}

/** R88-P item 9: Create's Google box note when the text Google gets holds a phone number, or null. */
export function googlePhoneNote(
  input: Omit<PlatformPreviewInput, "platform"> & { platform?: "google_business_profile" },
): string | null {
  const text = buildPlatformPreview({ ...input, platform: "google_business_profile" }).rendered;
  return looksLikePhoneNumber(text) ? GOOGLE_PHONE_NOTE : null;
}
