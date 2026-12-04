import { hashtagsIn } from "@/lib/hashtags";
import { PLATFORM_CAPTION_LIMITS } from "@/lib/platformLimits";
import { truncateGraphemesAtWord } from "@/lib/truncate";

/**
 * Instagram's caption rules in one client-safe place (R88-P item 7):
 * server/platforms/instagramClient.ts posts with them and the composer's
 * preview (lib/platformPreview.ts) shows with them, so the preview is what is
 * posted, hashtags and mentions fitted too.
 */

/**
 * Apply Instagram's caption limit (2,200 characters) the same way the preview
 * does, reading the number from the shared `platformLimits.ts` map. Instagram
 * rejects a longer caption outright, so without this an over-long caption
 * failed the whole publish (2026-11-01 audit). R62 platform-clients L1: cut at
 * the last whole word, so a #tag or @mention is never sent in part (and
 * fitInstagramTags never names a piece of one).
 */
export function computeInstagramCaption(caption: string): string {
  const { charLimit, ellipsis } = PLATFORM_CAPTION_LIMITS.instagram;
  // instagram's charLimit is always a number (see platformLimits.ts); the null
  // check only exists to satisfy the shared `Record<Platform, ...>` type.
  return charLimit === null ? caption : truncateGraphemesAtWord(caption, charLimit, { ellipsis });
}

/**
 * G1 (R2 L3): Instagram refuses a caption with more than 30 hashtags or more
 * than 20 @mentions (content-publishing limitations,
 * https://developers.facebook.com/docs/instagram-platform/content-publishing).
 */
export const INSTAGRAM_MAX_HASHTAGS = 30;
export const INSTAGRAM_MAX_MENTIONS = 20;

// A tag follows the shared rule (lib/hashtags.ts). A mention, likewise, starts
// the text or follows a character that cannot be part of a word, so
// "hello@example.com" is not one. A username never ends with a period, so
// "@sam." at the end of a sentence is "@sam".
const MENTION_PATTERN = /(?<![\p{L}\p{N}_.@])@([A-Za-z0-9_](?:[A-Za-z0-9._]*[A-Za-z0-9_])?)/gu;

/**
 * Fit a feed caption to those limits, keeping the text in order. Hashtags past
 * the 30th are dropped: the workspace footer's hashtags come last
 * (captionFooter.ts), so they go first, then the caption's own trailing ones;
 * `droppedHashtags` names them for the result's note (R3-publishing L2).
 * Mentions past the 20th stay as plain words without the "@"; `plainMentions`
 * names them for the result's note. A caption within both is returned as is.
 */
export function fitInstagramTags(caption: string): {
  caption: string;
  plainMentions: string[];
  droppedHashtags: string[];
} {
  let text = caption;

  const allTags = hashtagsIn(text);
  const extraTags = allTags.slice(INSTAGRAM_MAX_HASHTAGS);
  // Named once each, ignoring case, and never a tag the post still carries.
  const kept = new Set(allTags.slice(0, INSTAGRAM_MAX_HASHTAGS).map((match) => match[0].toLowerCase()));
  const droppedHashtags: string[] = [];
  for (const match of extraTags) {
    const key = match[0].toLowerCase();
    if (kept.has(key) || droppedHashtags.some((tag) => tag.toLowerCase() === key)) continue;
    droppedHashtags.push(match[0]);
  }
  if (extraTags.length > 0) {
    // From the end, so earlier indices stay valid. Each tag goes with the spaces
    // before it, so no double space or trailing blank is left behind.
    for (const match of extraTags.reverse()) {
      const end = match.index + match[0].length;
      let start = match.index;
      while (start > 0 && (text[start - 1] === " " || text[start - 1] === "\t")) start -= 1;
      text = text.slice(0, start) + text.slice(end);
    }
    // A footer line of hashtags only can now be empty.
    text = text.replace(/\n[ \t]*\n(?:[ \t]*\n)+/g, "\n\n").trimEnd();
  }

  const plainMentions: string[] = [];
  let mentions = 0;
  text = text.replace(MENTION_PATTERN, (whole, name: string) => {
    mentions += 1;
    if (mentions <= INSTAGRAM_MAX_MENTIONS) return whole;
    if (!plainMentions.includes(name)) plainMentions.push(name);
    return name;
  });

  return { caption: text, plainMentions, droppedHashtags };
}

/**
 * The feed caption Instagram is sent, and how the preview marks what fitting
 * changed: cut to 2,200 first, so only tags and mentions in the text sent are
 * fitted (R61 platform-clients-2 L1).
 */
export function instagramFeedCaption(caption: string): ReturnType<typeof fitInstagramTags> {
  return fitInstagramTags(computeInstagramCaption(caption));
}

/** The preview's mark for what fitting changed, or null when it changed nothing. */
export function instagramTagsPreviewNote(fitted: Pick<ReturnType<typeof fitInstagramTags>, "plainMentions" | "droppedHashtags">): string | null {
  const notes = [
    fitted.droppedHashtags.length > 0 ? `Hashtags after the ${INSTAGRAM_MAX_HASHTAGS}th are left out.` : null,
    fitted.plainMentions.length > 0 ? `@mentions after the ${INSTAGRAM_MAX_MENTIONS}th go out as plain text.` : null,
  ].filter((note): note is string => note !== null);
  return notes.length > 0 ? notes.join(" ") : null;
}
