import type { Platform } from "@prisma/client";

import { pinterestApiEnv } from "@/lib/pinterestApi";

/**
 * Which platforms are still reviewing Vibe Socials: the one place every
 * "still reviewing" text reads (the setup guide's notes, the client connect
 * link's note, the dashboard's first step, the Privacy page's Pinterest
 * paragraph, Create's TikTok private-account line and the TikTok Switch
 * account dialog's private-account steps). When a platform
 * approves the app (or refuses again), make the changes docs/OPERATING.md
 * names under "When a platform approves Vibe Socials (or refuses again)".
 * Safe in client code: it reads no environment.
 */

/**
 * LinkedIn's Standard tier (TikTok's Direct Post audit passed in December 2026).
 * Remove a platform when it approves the app; put it back if the approval is
 * withdrawn.
 */
export const STILL_REVIEWING: readonly Platform[] = ["linkedin"];

/**
 * Is `platform` still reviewing the app? Pinterest is, exactly while it runs
 * in test mode (pinterestReviewOpen, read on the server and passed in). A
 * caller that cannot know the mode (client code) leaves it out, and Pinterest
 * then counts as reviewing, so nothing promises it.
 */
export function appReviewOpen(platform: Platform, mode?: { pinterestTestMode: boolean }): boolean {
  if (platform === "pinterest") return mode?.pinterestTestMode ?? true;
  return STILL_REVIEWING.includes(platform);
}

/** Server only: Pinterest reviews the app while PINTEREST_API_ENV is sandbox (lib/pinterestApi.ts). */
export function pinterestReviewOpen(env: Record<string, string | undefined> = process.env): boolean {
  return pinterestApiEnv(env) === "sandbox";
}
