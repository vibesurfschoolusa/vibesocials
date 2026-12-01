import type { Platform } from "@prisma/client";

import { TIKTOK_LAST_POST_PUBLIC_ACCOUNT_TEXT } from "./tiktokPostRules";

/**
 * Create's line when TikTok refused the workspace's last post for a public
 * account and TikTok is ticked again, or null. Kept outside the composer: its
 * TikTok lines are pinned byte for byte (create-post-form.test.ts).
 */
export function publicAccountRefusalLine(selected: readonly Platform[], lastRefused: boolean): string | null {
  return lastRefused && selected.includes("tiktok") ? TIKTOK_LAST_POST_PUBLIC_ACCOUNT_TEXT : null;
}
