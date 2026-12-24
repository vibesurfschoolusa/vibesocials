import type { Platform } from "@prisma/client";

import { appReviewOpen } from "@/lib/platformApproval";
import { PLATFORM_ORDER, platformLabel } from "@/lib/platforms";
import { SUPPORT_EMAIL } from "@/lib/siteInfo";

/**
 * What each platform needs before it can be connected, what the user sees
 * while connecting, and what to know afterwards: the facts behind /help.
 * Display-only, safe to import into client components.
 */
export interface PlatformGuide {
  /** The element id of the platform's section on /help. */
  anchor: string;
  /** What must be true before connecting. */
  needs: string[];
  /** What the user does and sees. */
  steps: string[];
  tips: string[];
  /**
   * A platform review that is still open: set only while lib/platformApproval.ts
   * lists the platform as reviewing, so the note goes when it approves.
   */
  status?: string;
}

export const PLATFORM_GUIDES: Record<Platform, PlatformGuide> = {
  facebook_page: {
    anchor: "facebook-page",
    needs: [
      'You manage the Page (full control, or content access under the Page\'s "Page access" settings).',
    ],
    steps: [
      "In Settings, under Connections, click Connect.",
      "Facebook asks which Pages to share and to confirm the permissions.",
      "If you manage several Pages, Vibe Socials asks which one to post to.",
    ],
    tips: [
      "If the Page you want is not offered: click Connect again (Switch account if one is connected). On Facebook's screen choose to edit the access you gave (Facebook calls it Edit previous settings or Edit access), tick the Page and continue.",
      // Removing the app on Facebook ends the grant for every workspace that
      // one Facebook login connected, so it is the last resort.
      "If it is still not offered: on Facebook open Settings, Business integrations, remove Vibe Socials, then connect again. This disconnects Facebook and Instagram in every workspace connected with that Facebook login, so reconnect each of them afterwards.",
      "Photos and videos are supported; videos are posted as Reels.",
    ],
  },
  instagram: {
    anchor: "instagram",
    needs: [
      "A professional (business) Instagram account that is linked to a Facebook Page you manage.",
      'To switch: in the Instagram app, Settings, "Account type and tools".',
    ],
    steps: [
      "Connecting goes through Facebook's sign-in.",
      "If several Instagram accounts qualify, Vibe Socials asks which one.",
    ],
    tips: [
      "A personal Instagram account cannot be connected.",
      "If the Page you want is not offered: click Connect again (Switch account if one is connected). On Facebook's screen choose to edit the access you gave (Facebook calls it Edit previous settings or Edit access), tick the Page and continue.",
      // Removing the app on Facebook ends the grant for every workspace that
      // one Facebook login connected, so it is the last resort.
      "If it is still not offered: on Facebook open Settings, Business integrations, remove Vibe Socials, then connect again. This disconnects Facebook and Instagram in every workspace connected with that Facebook login, so reconnect each of them afterwards.",
      "Photos are fitted to Instagram's allowed shapes automatically.",
    ],
  },
  youtube: {
    anchor: "youtube",
    needs: ["A YouTube channel on the Google account you sign in with."],
    steps: ["Choose the Google account and channel, then allow access."],
    tips: [
      "Videos only.",
      "To post to a channel you do not own, its owner adds your Google account as a manager (this works for Brand Account channels).",
    ],
  },
  google_business_profile: {
    anchor: "google-business-profile",
    needs: [
      "You are an owner or manager of the Business Profile.",
      "Google has verified the Business Profile. Until it has, Google holds its posts as Pending and does not show them on Search or Maps.",
    ],
    steps: [
      "Sign in with Google and allow access.",
      "Then, back in Settings, choose the Maps location to post to.",
    ],
    tips: [
      "Posts appear on the Maps listing.",
      "Replies to Google reviews are on the Reviews page.",
    ],
  },
  linkedin: {
    anchor: "linkedin",
    needs: ["You are a Super admin of the company page."],
    steps: [
      "Vibe Socials first offers to open LinkedIn's sign-out page, so that you can sign in as the right person.",
      "If you administer several pages, it asks which one.",
    ],
    tips: ["Posts go out as the company.", "Personal profiles are not supported."],
    status: appReviewOpen("linkedin")
      ? `LinkedIn is reviewing Vibe Socials. If connecting your company page fails before the review finishes, write to ${SUPPORT_EMAIL}.`
      : undefined,
  },
  x: {
    anchor: "x",
    needs: ["The X account you want to post from."],
    steps: ["Sign in to that account on X and authorize."],
    tips: [
      "X refuses posts from apps that @mention accounts, so Vibe Socials removes @mentions from the X version of a post.",
    ],
  },
  tiktok: {
    anchor: "tiktok",
    needs: ["A TikTok account."],
    steps: [
      "Sign in on TikTok and allow access.",
      "Each time you post, you choose who can see the video and the other TikTok settings shown on the Create page.",
    ],
    tips: ["Videos only."],
    // R96-O item 5: TikTok's refusal says to set the account to private, so this says how.
    status: appReviewOpen("tiktok")
      ? "TikTok is reviewing Vibe Socials. Until the review finishes, posts can only go to TikTok accounts that are set to private. To make yours private, open the TikTok app, go to Profile, then Menu, then Settings and privacy, then Privacy, and turn on Private account."
      : undefined,
  },
  pinterest: {
    anchor: "pinterest",
    needs: ["A Pinterest account with at least one board that is not secret."],
    steps: [
      "Sign in on Pinterest and allow access.",
      "If you have several boards, choose the one to pin to.",
    ],
    tips: ["Every Pin goes on that board."],
  },
};

/**
 * Pinterest's note while it runs in test mode (PINTEREST_API_ENV=sandbox,
 * lib/pinterestApi.ts): the sandbox shows Pins only to the connected account
 * and takes no video Pins.
 */
export const PINTEREST_TEST_MODE_NOTE =
  "Pinterest is reviewing Vibe Socials. Until the review finishes, Pins go to Pinterest's test area, where only the connected account sees them, and only photos can be pinned.";

/**
 * The note /help shows above a platform's guide. The mode is passed in, so
 * PLATFORM_GUIDES stays free of the environment and safe in client code.
 */
export function guideNote(platform: Platform, mode: { pinterestTestMode: boolean }): string | undefined {
  if (!appReviewOpen(platform, mode)) return undefined;
  return platform === "pinterest" ? PINTEREST_TEST_MODE_NOTE : PLATFORM_GUIDES[platform].status;
}

/** The platform's section of the setup guide. */
export function platformHelpHref(platform: Platform): string {
  return `/help#${PLATFORM_GUIDES[platform].anchor}`;
}

/**
 * The dashboard's first step, before its link to the setup guide: which of
 * the offered platforms have no review open (lib/platformApproval.ts), so a
 * newcomer starts with one that works. Null when none does. Pinterest is
 * named only when `mode` says test mode is off; without a mode it is not
 * promised (it stays on the Connections list where configured).
 */
export function readyToConnectSentence(
  available: readonly Platform[],
  mode?: { pinterestTestMode: boolean },
): string | null {
  const ready = PLATFORM_ORDER.filter((platform) => available.includes(platform) && !appReviewOpen(platform, mode)).map(
    platformLabel,
  );
  if (ready.length === 0) return null;
  const names = ready.length === 1 ? ready[0] : `${ready.slice(0, -1).join(", ")} and ${ready[ready.length - 1]}`;
  return `${names} ${ready.length === 1 ? "connects" : "connect"} right away today; the others are explained in the`;
}
