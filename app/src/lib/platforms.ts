import type { Platform } from "@prisma/client";

/**
 * Human-readable platform names for display. Display-only — never carries
 * tokens or account secrets, safe to import into client components.
 */
export const PLATFORM_LABELS: Record<Platform, string> = {
  tiktok: "TikTok",
  youtube: "YouTube",
  instagram: "Instagram",
  x: "X",
  linkedin: "LinkedIn",
  facebook_page: "Facebook Page",
  google_business_profile: "Google Business Profile",
  pinterest: "Pinterest",
};

/** Stable display order for platform chips / status badges. */
export const PLATFORM_ORDER: readonly Platform[] = [
  "tiktok",
  "youtube",
  "instagram",
  "x",
  "linkedin",
  "facebook_page",
  "google_business_profile",
  "pinterest",
];

/** Resolve a platform's display label, falling back to the raw enum value. */
export function platformLabel(platform: Platform): string {
  return PLATFORM_LABELS[platform] ?? platform;
}

/** Heading over the per-platform captions in the Queue card and the approval email. */
export const PLATFORM_CAPTIONS_HEADING = "Platform-specific captions";

/** One per-platform caption, ready to render as `{label}: {text}`. */
export interface PlatformCaptionEntry {
  platform: Platform;
  label: string;
  text: string;
}

/**
 * 2026-11-01 audit (M1): the per-platform captions an approver is shown (the
 * Queue card and the approval-request email), in the app's stable platform
 * order. Empty texts are skipped — the publisher falls back to the base caption
 * for them — and `null`/`undefined` (a post with no overrides) yields `[]`, so
 * callers render the section only when the result is non-empty. The map comes
 * from `PostJobDTO.platformCaptions`, which the server derives from the same
 * caption source the publish path uses.
 */
export function platformCaptionEntries(
  platformCaptions: Partial<Record<Platform, string>> | null | undefined,
): PlatformCaptionEntry[] {
  if (!platformCaptions) return [];
  return PLATFORM_ORDER.flatMap((platform) => {
    const text = platformCaptions[platform];
    return text ? [{ platform, label: platformLabel(platform), text }] : [];
  });
}

/**
 * Where every "Connect" / "Go to connections" link leads: the Connections
 * section of Settings (app/settings/page.tsx, id="connections"), not the top of
 * the page, which starts with caption settings (2026-11-09 first-run check).
 */
export const SETTINGS_CONNECTIONS_HREF = "/settings#connections";

/**
 * Product maturity notes for the UI (sandbox modes, partial analytics, etc.).
 * Display-only; never carries secrets. Empty string means production-ready
 * with no special callout.
 */
export const PLATFORM_MATURITY_NOTES: Partial<Record<Platform, string>> = {
  // LinkedIn's note ("requires Community Management API access on the LinkedIn
  // app") was removed 2026-11-09: the app has that access, and company-page
  // posting through the current REST APIs is live.
};

/**
 * Short account-requirement badges for the connect list, so a new user sees
 * which platforms need more than a personal account BEFORE starting an OAuth
 * flow they can't finish. Display-only; absent means a personal account works
 * (YouTube, X, TikTok). TikTok's "Sandbox mode" badge was removed in 2026-11:
 * the TikTok app has been in production since 2026-01-19, and the badge read
 * as "unfinished" in the Direct Post audit demo.
 */
export const PLATFORM_CONNECT_REQUIREMENTS: Partial<Record<Platform, string>> =
  {
    instagram: "Business account required",
    linkedin: "Company page required",
    facebook_page: "Facebook Page required",
    google_business_profile: "Business Profile required",
  };

/**
 * Short note on the dashboard's YouTube card: how often numbers are read
 * (youtubeMetricsSync.ts hourly; socialMetricsSync.ts daily for a post's
 * first 7 days, then weekly until 60 days) and where the other platforms'
 * numbers show.
 */
export function metricsMaturityNote(available: readonly Platform[]): string {
  // The platforms socialMetricsSync.ts reads, as the sentence names them;
  // only those the site offers (Pinterest needs its app set: advertisedPlatforms).
  const daily = DAILY_METRIC_NAMES.filter(([platform]) => available.includes(platform)).map(([, name]) => name);
  const list = daily.length > 1 ? `${daily.slice(0, -1).join(", ")} and ${daily[daily.length - 1]}` : daily.join("");
  return `YouTube numbers update every hour (once a day for videos older than 60 days). ${list} numbers update once a day for a post's first 7 days, then about once a week until it is 60 days old, and show on each post in Activity.`;
}

/**
 * The offered platforms whose post numbers are really read today, for
 * {@link metricsMaturityNote}. In Pinterest test mode socialMetricsSync.ts
 * makes no Pinterest call, so the sentence must not promise Pin numbers (R74).
 * The server passes the mode; client code never reads env.
 */
export function platformsWithNumbers(available: readonly Platform[], pinterestTestMode: boolean): readonly Platform[] {
  return pinterestTestMode ? available.filter((platform) => platform !== "pinterest") : available;
}

const DAILY_METRIC_NAMES: ReadonlyArray<readonly [Platform, string]> = [
  ["instagram", "Instagram"],
  ["facebook_page", "Facebook"],
  ["linkedin", "LinkedIn"],
  ["pinterest", "Pinterest"],
];

/**
 * Task 7 — human-readable labels for TikTok's privacy levels, shown in the
 * publish-now confirmation dialog (composer) and the Queue's target/privacy
 * summary line. Falls back to the raw value for any level not listed here
 * (mirrors `platformLabel`'s fallback pattern). Single definition — Task 8
 * moved this here from a local copy in create-post-form.tsx so both call
 * sites stay in sync.
 */
export const TIKTOK_PRIVACY_LABELS: Record<string, string> = {
  PUBLIC_TO_EVERYONE: "Public (everyone)",
  MUTUAL_FOLLOW_FRIENDS: "Friends",
  SELF_ONLY: "Private (only me)",
  FOLLOWER_OF_CREATOR: "Followers",
};
