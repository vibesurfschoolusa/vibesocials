import type { Platform } from "@prisma/client";

import {
  mediaKindOf,
  mediaTypeList,
  type MediaTypes,
  PLATFORM_ACCEPTED_MEDIA,
  platformAcceptsFiles,
  platformAcceptsTextOnly,
  platformFilesReason,
} from "./platformLimits";
import { platformLabel } from "./platforms";

/**
 * Pure rules for WHICH platforms a post may go to (2026-11-01 audit, Task 9),
 * shared by the composer and `POST /api/posts` so the two can't drift:
 *
 * - media compatibility — a platform whose client rejects the media type is
 *   disabled in the composer and refused / skipped on the server;
 * - ruling R5 — a TikTok privacy level is required whenever TikTok is a target,
 *   for every intent (publish now, schedule, draft).
 *
 * No React, no database: unit-testable in the repo's node environment.
 */

/** Message shown (composer toast / inline) when TikTok lacks a privacy level. */
export const TIKTOK_PRIVACY_REQUIRED_MESSAGE = "Please select a privacy level for TikTok";

export interface PlatformSplit {
  compatible: Platform[];
  incompatible: Platform[];
}

/**
 * Partition `platforms` by whether their client accepts the post's files: one
 * MIME type, or every file's in order (each platform judged on the files it
 * receives, platformFilesReason).
 */
export function splitPlatformsByMedia(
  platforms: readonly Platform[],
  mimeType: MediaTypes,
): PlatformSplit {
  const compatible: Platform[] = [];
  const incompatible: Platform[] = [];
  for (const platform of platforms) {
    (platformAcceptsFiles(platform, mimeType) ? compatible : incompatible).push(platform);
  }
  return { compatible, incompatible };
}

/** What a platform takes, for messages: "video only", "images only", "images or video". */
function acceptedMediaWords(platform: Platform): string {
  const kinds = PLATFORM_ACCEPTED_MEDIA[platform];
  if (kinds.length > 1) return "images or video";
  return kinds[0] === "video" ? "video only" : "images only";
}

/** "Instagram (MP4 or MOV only), YouTube (video only)" for platforms that can't take this media. */
function namedWithMediaWords(platforms: readonly Platform[], mimeType: MediaTypes): string {
  const first = mediaTypeList(mimeType)?.[0];
  const kind = first === undefined ? null : mediaKindOf(first);
  // A platform that takes this kind but refuses the format (a WebM for
  // Instagram) names the formats it takes, as the composer does.
  const words = (platform: Platform) =>
    kind !== null && PLATFORM_ACCEPTED_MEDIA[platform].includes(kind)
      ? (platformFilesReason(platform, mimeType) ?? acceptedMediaWords(platform))
      : acceptedMediaWords(platform);
  return platforms.map((platform) => `${platformLabel(platform)} (${words(platform)})`).join(", ");
}

/**
 * Add many's line for the chosen platforms a row's file skips, in the same
 * words as the 400 message (R17 CC2 review), or null when none is skipped.
 */
export function skippedForMediaLine(
  skipped: readonly Platform[],
  mimeType: MediaTypes,
): string | null {
  if (skipped.length === 0) return null;
  return `Skips ${namedWithMediaWords(skipped, mimeType)} for this file.`;
}

/** 400 message naming every platform that can't publish this media. */
export function incompatibleMediaMessage(
  incompatible: readonly Platform[],
  mimeType: MediaTypes,
): string {
  const named = namedWithMediaWords(incompatible, mimeType);
  const types = mediaTypeList(mimeType);
  const first = types?.[0];
  const subject =
    types && types.length > 1
      ? "these photos"
      : first && first.startsWith("video/")
        ? "a video"
        : first && first.startsWith("image/")
          ? "an image"
          : "this file type";
  return `These platforms can't publish ${subject}: ${named}. Remove them from platforms or choose different media.`;
}

/**
 * Why taking photos out would lose a platform, or null. A platform gets only
 * the first photos (Google one, X four), so Create takes a JPG then a WebP for
 * Google, and without the JPG Google would refuse the post at its time. A
 * platform that couldn't publish the photos `before` either is no reason.
 */
export function photosLeftRefusal(
  targets: readonly Platform[],
  before: readonly string[],
  left: readonly string[],
): string | null {
  const lost = targets.find((platform) => platformAcceptsFiles(platform, before) && !platformAcceptsFiles(platform, left));
  if (!lost) return null;
  const name = platformLabel(lost);
  return `${name} can't publish the photos that would be left: ${platformFilesReason(lost, left)}. Press Put back and choose again, or make a new post without ${name}.`;
}

/**
 * Is TikTok a target without an explicit privacy level? "Explicit" means a
 * non-blank string — the empty string the composer starts with is exactly the
 * "not chosen yet" state the client would otherwise silently default to
 * SELF_ONLY at publish time.
 */
export function isTikTokPrivacyMissing(
  targets: readonly Platform[],
  tiktokMetadata: { privacyLevel?: unknown } | null | undefined,
): boolean {
  if (!targets.includes("tiktok")) return false;
  const level = tiktokMetadata?.privacyLevel;
  return !(typeof level === "string" && level.trim().length > 0);
}

/**
 * TikTok guideline 3b: branded content (a paid partnership) can only be public
 * or friends, never "only me". The composer disables the combination; this
 * refuses it on the server too.
 */
export function isTikTokBrandedContentPrivate(
  targets: readonly Platform[],
  tiktokMetadata: { privacyLevel?: unknown; brandedContent?: unknown } | null | undefined,
): boolean {
  if (!targets.includes("tiktok")) return false;
  return tiktokMetadata?.brandedContent === true && tiktokMetadata?.privacyLevel === "SELF_ONLY";
}

export type PostTargetingErrorCode =
  | "PLATFORM_MEDIA_MISMATCH"
  | "PLATFORM_NEEDS_MEDIA"
  | "NO_COMPATIBLE_PLATFORMS"
  | "TIKTOK_PRIVACY_REQUIRED"
  | "TIKTOK_BRANDED_CONTENT_PRIVATE";

/**
 * Thrown by the pure target checks below. `POST /api/posts` maps it to a 400
 * `{ error, code, platforms }`; `code` lets callers branch without string
 * matching `message`.
 */
export class PostTargetingError extends Error {
  readonly code: PostTargetingErrorCode;
  readonly platforms: Platform[];

  constructor(code: PostTargetingErrorCode, message: string, platforms: Platform[] = []) {
    super(message);
    this.name = "PostTargetingError";
    this.code = code;
    this.platforms = platforms;
  }
}

/**
 * Validate an EXPLICIT `platforms` list against the media and the TikTok rule.
 * No-op when no list was sent (the implicit case is `narrowConnectionsForPost`).
 * Media is checked first: asking for TikTok with an image is a mismatch, not a
 * missing privacy level.
 */
export function assertPostTargetsValid(
  targetPlatforms: readonly Platform[] | undefined,
  mimeType: MediaTypes,
  tiktokMetadata: { privacyLevel?: unknown; brandedContent?: unknown } | null | undefined,
): void {
  if (!targetPlatforms) return;

  const { incompatible } = splitPlatformsByMedia(targetPlatforms, mimeType);
  if (incompatible.length > 0) {
    throw new PostTargetingError(
      "PLATFORM_MEDIA_MISMATCH",
      incompatibleMediaMessage(incompatible, mimeType),
      incompatible,
    );
  }

  if (isTikTokPrivacyMissing(targetPlatforms, tiktokMetadata)) {
    throw new PostTargetingError(
      "TIKTOK_PRIVACY_REQUIRED",
      "tiktokMetadata.privacyLevel is required when posting to TikTok.",
      ["tiktok"],
    );
  }

  if (isTikTokBrandedContentPrivate(targetPlatforms, tiktokMetadata)) {
    throw new PostTargetingError(
      "TIKTOK_BRANDED_CONTENT_PRIVATE",
      "Branded content visibility cannot be set to private.",
      ["tiktok"],
    );
  }
}

/**
 * Which connections an IMMEDIATE post fans out to (dead ones included: the
 * create helpers give them a failed RECONNECT_REQUIRED row, G1).
 *
 * - Explicit list: validated by `assertPostTargetsValid`, then the connections
 *   narrowed to it (a listed platform with no connection at all gets a failed
 *   CONNECTION_GONE row from the create helpers).
 * - No list ("every connection", legacy callers): connections whose client
 *   can't publish the media are SKIPPED — no result row, no doomed failure. If
 *   connections exist but none can publish it, `NO_COMPATIBLE_PLATFORMS`. A
 *   compatible TikTok still needs a privacy level (R5).
 *
 * Scheduled/draft posts resolve their fan-out at run time and don't call this.
 */
export function narrowConnectionsForPost<T extends { platform: Platform }>(args: {
  connections: readonly T[];
  targetPlatforms: readonly Platform[] | undefined;
  mimeType: MediaTypes;
  tiktokMetadata: { privacyLevel?: unknown } | null | undefined;
}): T[] {
  const { connections, targetPlatforms, mimeType, tiktokMetadata } = args;

  if (targetPlatforms) {
    assertPostTargetsValid(targetPlatforms, mimeType, tiktokMetadata);
    return connections.filter((c) => targetPlatforms.includes(c.platform));
  }

  const compatible = connections.filter((c) => platformAcceptsFiles(c.platform, mimeType));
  if (connections.length > 0 && compatible.length === 0) {
    throw new PostTargetingError(
      "NO_COMPATIBLE_PLATFORMS",
      "None of your connected platforms can publish this type of media.",
      connections.map((c) => c.platform),
    );
  }
  if (
    isTikTokPrivacyMissing(
      compatible.map((c) => c.platform),
      tiktokMetadata,
    )
  ) {
    throw new PostTargetingError(
      "TIKTOK_PRIVACY_REQUIRED",
      "tiktokMetadata.privacyLevel is required when posting to TikTok.",
      ["tiktok"],
    );
  }
  return compatible;
}

/** 400 for a post without a photo whose text is empty after trimming. */
export const TEXT_POST_EMPTY_MESSAGE = "Write something to post, or add a photo or video.";

/** 400 for a post without a photo that asks for a Story placement. */
export const TEXT_POST_STORY_MESSAGE = "A Story needs a photo or video.";

/** Shown beside a platform the composer can't offer for a post without a file. */
export const NEEDS_MEDIA_REASON = "Needs a photo or video";

/** "Instagram needs a photo or video." / "Instagram and TikTok need a photo or video." */
export function needsMediaMessage(platforms: readonly Platform[]): string {
  const labels = platforms.map(platformLabel);
  if (labels.length === 1) return `${labels[0]} needs a photo or video.`;
  const named = `${labels.slice(0, -1).join(", ")} and ${labels[labels.length - 1]}`;
  return `${named} need a photo or video.`;
}

/**
 * Validate an EXPLICIT platform list for a post without a file: every platform
 * must be one that publishes text alone. No-op when no list was sent.
 */
export function assertTextPostTargetsValid(targetPlatforms: readonly Platform[] | undefined): void {
  if (!targetPlatforms) return;
  const needMedia = targetPlatforms.filter((platform) => !platformAcceptsTextOnly(platform));
  if (needMedia.length > 0) {
    throw new PostTargetingError("PLATFORM_NEEDS_MEDIA", needsMediaMessage(needMedia), needMedia);
  }
}

/**
 * Which connections an IMMEDIATE post without a file fans out to: the
 * explicit list (validated), or with none every connection that publishes text
 * alone. TikTok never takes text alone, so its privacy rule cannot apply.
 */
export function narrowConnectionsForTextPost<T extends { platform: Platform }>(args: {
  connections: readonly T[];
  targetPlatforms: readonly Platform[] | undefined;
}): T[] {
  const { connections, targetPlatforms } = args;
  if (targetPlatforms) {
    assertTextPostTargetsValid(targetPlatforms);
    return connections.filter((c) => targetPlatforms.includes(c.platform));
  }
  const compatible = connections.filter((c) => platformAcceptsTextOnly(c.platform));
  if (connections.length > 0 && compatible.length === 0) {
    throw new PostTargetingError(
      "NO_COMPATIBLE_PLATFORMS",
      "None of your connected platforms can publish a post without a photo or video.",
      connections.map((c) => c.platform),
    );
  }
  return compatible;
}

export interface ComposerPlatformChoice {
  platform: Platform;
  /** Checked = will be published to. Always false when disabled. */
  checked: boolean;
  /** Why the checkbox is disabled (incompatible media), else null. */
  disabledReason: string | null;
}

/**
 * The composer's "Publish to" list, derived from the connected platforms, the
 * user's explicit opt-outs and the chosen media. Platforms the media can't go
 * to render disabled-and-unchecked with a reason. Derived rather than written
 * into state, so choosing different media later restores the user's own choices.
 *
 * `opts.noFile`: the person has written a post with no file attached, so only
 * the platforms that publish text alone can be chosen. Without it, a null
 * `mimeType` still means "no media chosen yet" and accepts everything.
 * `mimeType` may list every file's type, in order (several photos).
 */
export function deriveComposerPlatforms(
  connected: readonly Platform[],
  deselected: ReadonlySet<Platform>,
  mimeType: MediaTypes,
  opts: { noFile?: boolean } = {},
): { choices: ComposerPlatformChoice[]; selected: Platform[] } {
  const choices = connected.map((platform): ComposerPlatformChoice => {
    const disabledReason =
      opts.noFile && !platformAcceptsTextOnly(platform)
        ? NEEDS_MEDIA_REASON
        : platformFilesReason(platform, mimeType);
    return {
      platform,
      checked: disabledReason === null && !deselected.has(platform),
      disabledReason,
    };
  });
  return {
    choices,
    selected: choices.filter((c) => c.checked).map((c) => c.platform),
  };
}
