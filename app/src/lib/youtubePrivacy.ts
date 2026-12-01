import type { YouTubePostMetadata } from "@/server/platforms/types";

export type YouTubePrivacy = YouTubePostMetadata["privacyStatus"];

/** The values Workspace.youtubePrivacyDefault may hold; null means Public. */
export const YOUTUBE_PRIVACY_VALUES: readonly YouTubePrivacy[] = ["public", "unlisted", "private"];

/**
 * One plain line under every YouTube privacy select (Create and Add many), so
 * the person sees what each choice does before an upload lands off their channel.
 */
export const YOUTUBE_PRIVACY_HELP =
  "Public: anyone can find it on your channel and in search. Unlisted: only people with the link. Private: only you.";

export function isYouTubePrivacy(value: unknown): value is YouTubePrivacy {
  return typeof value === "string" && (YOUTUBE_PRIVACY_VALUES as readonly string[]).includes(value);
}

/**
 * The visibility a new YouTube post starts with. Never set is Public (the owner
 * found Unlisted uploads missing from the channel on 2026-11-30), and a stored
 * value that isn't one of the three, say a hand-edited row, reads as Public too.
 */
export function youtubePrivacyFromWorkspace(stored: string | null | undefined): YouTubePrivacy {
  return isYouTubePrivacy(stored) ? stored : "public";
}
