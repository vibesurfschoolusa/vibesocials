import type { Platform } from "@prisma/client";
import { BULK_ALREADY_CREATED_NOTE } from "@/lib/bulkDraft";
import { toDateTimeLocalValue } from "@/lib/scheduling";

import { pageWorkspaceRefusalText } from "@/lib/workspaceChanged";
import { requestPhotoDescription, withPhotoDescriptions } from "@/components/composer/attached-photos";
import {
  buildReusePostBody,
  buildUploadPostBody,
  type CreatePostRequest,
  type CreatePostReuseRequest,
  type DeferredPostFields,
  type UploadedBlob,
} from "@/lib/createPostRequest";
import { parseGooglePostMetadata, type GoogleButton } from "@/lib/googlePostOptions";
import { SIGNED_OUT_ERROR } from "@/lib/signedOutMessage";
import { storyVideoLengthRefusal, type PlacementChoiceValue } from "@/lib/storyPlacement";
import { explainUploadFailure, UploadRefusedError } from "@/lib/uploadFailure";
import type { coverRequestFields } from "@/lib/videoCover";
import type { GoogleBusinessPostMetadata, YouTubePostMetadata } from "@/server/platforms/types";
import { answerLostText } from "@/lib/answerLost";
import { fetchOrNoAnswer, isNoAnswer } from "@/lib/requestNoAnswer";
import { tooManyTriesSentence, waitSecondsOf } from "@/lib/tooManyTriesText";
import { truncateGraphemesWithinCodePoints } from "@/lib/truncate";
import { platformsForRow } from "@/lib/bulkPosts";
import type { CaptionFooterUser } from "@/lib/captionFooter";
import { instagramVideoWidthNote, platformSizeReason } from "@/lib/platformLimits";
import { shortenedLine, shortenedPlatforms } from "@/lib/platformPreview";
import { platformLabel } from "@/lib/platforms";
import { browserLanguage } from "@/lib/aiLanguage";

/**
 * Add many's share of what makes Create pleasant (P1 parity): Improve, the
 * photo description, the video cover, Google options and Feed or
 * Story. Each one reuses Create's own request field and helper, so a batch
 * post is the post Create would have made.
 */

/** The one line under the caption box when Improve got no new caption. */
export const BULK_IMPROVE_FAILED_TEXT =
  "The caption was not improved and is as it was. Try again, or edit it yourself.";

/** Lead review 3 (R28 NN2): on a lost answer the AI ran and used the allowance; only its answer is missing, and nothing is saved. */
export const BULK_IMPROVE_LOST_TEXT = answerLostText(
  "the improved caption isn't shown",
  "The caption is as it was; try again, or edit it yourself.",
);
export const BULK_CAPTION_LOST_TEXT = answerLostText(
  "the caption isn't shown",
  "Nothing was saved; ask again, or write one yourself.",
);

/** The cover upload failed: Create's own sentence. */
export const BULK_COVER_FAILED_TEXT =
  "The cover image could not be uploaded. Try again, or choose Platform default.";

/**
 * What a failed cover upload says, on Create and in Add many (R21
 * publishing-flow L1): the reason explainUploadFailure finds (signed out,
 * storage full, the upload refused), else the cover sentence.
 */
export async function coverUploadFailedText(
  error: unknown,
  workspaceId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  const explained = await explainUploadFailure(error, workspaceId, fetchImpl);
  return explained instanceof UploadRefusedError ? explained.message : BULK_COVER_FAILED_TEXT;
}

/**
 * R45 pages-a L4, L5: a route's own sentence after the page's lead-in ("No
 * caption was written: …"), as Create says it; null when the answer carried
 * no readable sentence. Used for the daily AI limit, whose sentence names
 * whose budget ran out and the real wait. R57 pages-a L1: the sentence can
 * start with a co-owner's name (#284), so its case is never changed and the
 * lead-in is a sentence of its own.
 */
export function routeSentenceAfter(leadIn: string, routeError: unknown): string | null {
  if (typeof routeError !== "string" || !routeError.trim()) return null;
  return `${leadIn}. ${routeError.trim()}`;
}

/**
 * Why Improve got no new caption, by the answer's status, the way
 * captionFailedText says it for a caption (`status` null: no answer at all).
 * The server's own text stays in the console.
 */
export function improveFailedText(status: number | null, code: unknown, waitSeconds?: number, routeError?: unknown): string {
  if (status === 401) return SIGNED_OUT_ERROR;
  // R31: a page for another workspace, or from before the release.
  const workspaceText = pageWorkspaceRefusalText(code);
  if (workspaceText) return workspaceText;
  if (status === 429 && code === "AI_WORKSPACE_DAILY_LIMIT") {
    return (
      routeSentenceAfter("The caption was not improved", routeError) ??
      "The caption was not improved: the AI limit has been reached for now. Edit it yourself."
    );
  }
  if (status === 429) {
    // R42 review: the limit's own wait (up to 15 minutes), in the routes' words, when the answer names it.
    return waitSeconds === undefined
      ? "The caption was not improved: too many requests. Wait a few minutes, then try again."
      : `The caption was not improved. ${tooManyTriesSentence(waitSeconds)}`;
  }
  if (status === 403) {
    return "The caption was not improved: this workspace can't use AI right now. See the notice at the top of the page.";
  }
  // Improve is offered only for a caption with text, so a 400 is the length cap.
  if (status === 413 || status === 400) {
    return "The caption was not improved: it is too long to improve. Shorten it, or edit it yourself.";
  }
  return BULK_IMPROVE_FAILED_TEXT;
}

export type BulkImproveResult = { ok: true; caption: string } | { ok: false; error: string };

/** "Improve": the caption sent to POST /api/posts/enhance-caption exactly as Create sends it. */
export async function requestImprovedCaption(
  caption: string,
  /** R31: the workspace the page was drawn for (null: none yet, left out). */
  workspaceId: string | null,
  fetchImpl: typeof fetch = fetch,
): Promise<BulkImproveResult> {
  try {
    const response = await fetchOrNoAnswer(
      "/api/posts/enhance-caption",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ caption, ...(workspaceId ? { workspaceId } : {}) }),
      },
      fetchImpl,
    );
    const data = (await response.json().catch(() => null)) as
      | { enhancedCaption?: unknown; error?: unknown; code?: unknown }
      | null;
    if (!response.ok || typeof data?.enhancedCaption !== "string" || !data.enhancedCaption.trim()) {
      // The server's own text stays in the console, as for a failed caption.
      console.error("[Add many] Improve failed", { status: response.status, code: data?.code, error: data?.error });
      const wait = waitSecondsOf(data, response.headers.get("Retry-After"));
      return { ok: false, error: improveFailedText(response.ok ? null : response.status, data?.code, wait, data?.error) };
    }
    return { ok: true, caption: data.enhancedCaption };
  } catch (error: unknown) {
    console.error("[Add many] Improve failed", error);
    return { ok: false, error: isNoAnswer(error) ? BULK_IMPROVE_LOST_TEXT : BULK_IMPROVE_FAILED_TEXT };
  }
}

/** What deciding on an automatic description needs to know about a row. */
export interface AltTextRowState {
  mimeType: string;
  uploaded: boolean;
  /** Set for a Media item: never described automatically. */
  mediaItemId: string | null;
  altTextAsked: boolean;
}

/**
 * One automatic description per photo from the computer per batch: asked once
 * its file is stored, never for a video, never again. Never for a Media photo:
 * its saved description is not in the Media list, and a sent altText replaces
 * it, so it is described only when the user asks.
 */
export function wantsAltText(row: AltTextRowState): boolean {
  return row.mimeType.startsWith("image/") && row.uploaded && row.mediaItemId === null && !row.altTextAsked;
}

/** An AI switch read live: Create's "Generate a caption when media is added", Add many's "Write captions with AI". */
export interface AiSwitch {
  readonly current: boolean;
}

/**
 * R39 publishing L1: the one place an automatic AI request reads its switch.
 * Each asks right before its fetch, after any local work (a frame grab, the
 * caption before a description), so unticking meanwhile sends nothing more.
 */
export function aiSwitchOn(aiSwitch: AiSwitch): boolean {
  return aiSwitch.current;
}

/**
 * R40 publishing L2: the one check right before an automatic AI request's
 * fetch, on Create and in Add many: its switch is still on and the media it
 * is about is still there (not removed or replaced during the frame grab).
 *
 * R41 publishing L1: and, given the box it writes into (Add many's row), that
 * its answer could still be written: the box is empty, or Write again was
 * pressed (`overwrite`). Typed text is never replaced, so nothing is asked.
 */
export function automaticRequestMayGo(
  aiSwitch: AiSwitch,
  mediaStillThere: boolean,
  box?: { text: string; overwrite?: boolean },
): boolean {
  if (box && box.text.trim() && box.overwrite !== true) return false;
  return mediaStillThere && aiSwitchOn(aiSwitch);
}

/** One AI request of an Add many row (rowAiRequests). */
export interface RowAiRequest {
  /** Aborts the fetch when the request is let go. */
  signal: AbortSignal;
  /** False once it was let go (the person typed in its box): write nothing, say nothing. */
  live(): boolean;
  /** The request ended. Safe to call twice. */
  end(): void;
}

/**
 * R41 publishing L1, L2: Add many's running AI requests, one per row and box
 * ("caption" or "altText"). Typing in a box lets its request go at once, so
 * the row stops waiting for an answer that would be dropped; a new request in
 * the same box lets the old one go.
 */
export function rowAiRequests() {
  const running = new Map<string, AbortController>();
  const keyOf = (id: string, box: "caption" | "altText") => `${box}:${id}`;
  return {
    start(id: string, box: "caption" | "altText"): RowAiRequest {
      const key = keyOf(id, box);
      running.get(key)?.abort();
      const controller = new AbortController();
      running.set(key, controller);
      return {
        signal: controller.signal,
        live: () => !controller.signal.aborted,
        end: () => {
          if (running.get(key) === controller) running.delete(key);
        },
      };
    },
    /** Lets go of that box's request; true when one was running. */
    letGo(id: string, box: "caption" | "altText"): boolean {
      const key = keyOf(id, box);
      const controller = running.get(key);
      if (!controller) return false;
      running.delete(key);
      controller.abort();
      return true;
    },
  };
}

/**
 * A row's caption step, then its automatic description whatever the caption's
 * outcome (a failed caption still gets one). `describe` marks the row asked,
 * so Write again does not describe it a second time.
 *
 * F7 (R1 M2): with "Write captions with AI" off, nothing goes to the AI: only
 * `withoutAi` runs, which reads what the row needs from its own file (a
 * video's length and thumbnail) and leaves the caption box empty. R39: the
 * switch is read live (aiSwitchOn), again before the description, so turning
 * it off while the caption is written sends no photo to be described.
 */
export async function captionThenDescribe(
  id: string,
  steps: {
    writeCaption(id: string): Promise<void>;
    row(id: string): AltTextRowState | undefined;
    describe(id: string): Promise<void>;
    withoutAi?(id: string): Promise<void>;
  },
  { ai }: { ai: AiSwitch } = { ai: { current: true } },
): Promise<void> {
  if (!aiSwitchOn(ai)) {
    await steps.withoutAi?.(id);
    return;
  }
  try {
    await steps.writeCaption(id);
  } finally {
    const row = steps.row(id);
    if (row && wantsAltText(row) && automaticRequestMayGo(ai, true)) await steps.describe(id);
  }
}

/**
 * The photo's description from the AI, as Create's "Write it for me" asks for
 * it. Optional, so a failure is an empty description and nothing to show.
 */
export async function describePhotoOnce(
  blob: UploadedBlob,
  workspaceId: string | null,
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<string> {
  try {
    return await requestPhotoDescription(blob, workspaceId, fetchImpl, signal);
  } catch (error: unknown) {
    // Let go by typing (R41): not a failure.
    if (!signal?.aborted) console.error("[Add many] Photo description failed", error);
    return "";
  }
}

/**
 * The auto-caption route takes at most this many sibling captions, each at most
 * this many code points in whole graphemes, as its captionVariety keeps them
 * (R67: a UTF-16 cut sent half an emoji).
 */
const AVOID_MAX = 10;
const AVOID_LENGTH = 300;

/** Captions already written for the other rows, so the AI does not repeat them. */
export function siblingCaptions(rows: readonly { id: string; caption: string }[], ownId: string): string[] {
  return rows
    .filter((row) => row.id !== ownId)
    .map((row) => row.caption.trim())
    .filter(Boolean)
    .slice(0, AVOID_MAX)
    .map((caption) => truncateGraphemesWithinCodePoints(caption, AVOID_LENGTH));
}

/**
 * The POST /api/posts/auto-caption body for one row. `rows` must be the rows as
 * they are when the request is sent (rowsRef.current): rows are captioned one
 * at a time in order, so each one then sees the captions written just before it.
 */
export function autoCaptionRequestBody(
  rows: readonly { id: string; caption: string }[],
  id: string,
  blob: { url: string; mimeType: string },
  frames: readonly string[],
  /** R31: the workspace the page was drawn for (null: none yet, left out). */
  workspaceId: string | null,
): {
  blobUrl: string;
  mimeType: string;
  bulk: true;
  frames?: string[];
  avoidCaptions?: string[];
  workspaceId?: string;
  language?: string;
} {
  const avoidCaptions = siblingCaptions(rows, id);
  // R96-L: the caption's language when the business has no captions yet.
  const language = browserLanguage();
  return {
    blobUrl: blob.url,
    mimeType: blob.mimeType,
    bulk: true,
    ...(frames.length > 0 ? { frames: [...frames] } : {}),
    ...(avoidCaptions.length > 0 ? { avoidCaptions } : {}),
    ...(workspaceId ? { workspaceId } : {}),
    ...(language ? { language } : {}),
  };
}

/**
 * The batch's choice, per platform: false for Feed, true for Story, "both"
 * for Feed and Story (Q1). The Story rules apply to true and "both" alike.
 */
export interface BulkStories {
  instagram: boolean | "both";
  facebook: boolean | "both";
}

/** The batch's placement choice as BulkStories holds it. */
export function bulkStoryChoice(placement: PlacementChoiceValue): boolean | "both" {
  return placement === "both" ? "both" : placement === "story";
}

/** A row's request field for its batch choice. */
function storyField(choice: boolean | "both"): { placement: "story" | "both" } {
  return { placement: choice === "both" ? "both" : "story" };
}

/**
 * What a created row says. A Feed and Story row (the answer names its Story
 * job) says so; a held row says "Sent for approval" whatever it holds.
 */
/** R105-A: POST /api/posts found this row's post already made (its key was used before). */
export function isAlreadyCreatedAnswer(body: unknown): boolean {
  return typeof body === "object" && body !== null && (body as { alreadyCreated?: unknown }).alreadyCreated === true;
}

const EXISTING_STATE: Record<string, string> = {
  draft: "Saved as a draft",
  scheduled: "Scheduled",
  pending: "Publishing",
  in_progress: "Publishing",
  completed: "Published",
  failed: "Had a problem: open Activity to see why",
  cancelled: "Cancelled",
};

/**
 * R105-A fix round 4: a row whose post already existed shows that post as the
 * Queue does (its stored time, a draft, held for approval, published), never
 * the time or kind of the press that asked again, with a note why. Null for
 * any other answer.
 */
export function alreadyCreatedRow(body: unknown): { result: string; when: string } | null {
  if (!isAlreadyCreatedAnswer(body)) return null;
  const existing = (body as { existing?: { status?: unknown; scheduledFor?: unknown; awaitingApproval?: unknown } }).existing;
  const status = typeof existing?.status === "string" ? existing.status : "";
  const state = existing?.awaitingApproval === true ? "Sent for approval" : (EXISTING_STATE[status] ?? "Created");
  const at = typeof existing?.scheduledFor === "string" ? new Date(existing.scheduledFor) : null;
  return {
    result: `${state}. ${BULK_ALREADY_CREATED_NOTE}`,
    when: at && !Number.isNaN(at.getTime()) ? toDateTimeLocalValue(at) : "",
  };
}

export function bulkRowResultText(input: { heldForApproval: boolean; mode: "schedule" | "draft"; body: unknown }): string {
  const existing = alreadyCreatedRow(input.body);
  if (existing) return existing.result;
  if (input.heldForApproval) return "Sent for approval";
  const storyPostJobId = (input.body as { storyPostJobId?: unknown } | null)?.storyPostJobId;
  const feedAndStory = typeof storyPostJobId === "string" && storyPostJobId !== "";
  if (input.mode === "draft") return feedAndStory ? "Saved as drafts (feed and Story)" : "Saved as a draft";
  return feedAndStory ? "Scheduled (feed and Story)" : "Scheduled";
}

interface StoryRowInput {
  mimeType: string;
  /** The video's length once read; null or undefined when unknown (the platform decides, as on Create). */
  durationSec: number | null | undefined;
  /** The platforms this row goes to (platformsForRow). */
  platforms: readonly Platform[];
  stories: BulkStories;
}

/** Why this row cannot be the Story chosen for the batch, or null. Each row is one file, so only length matters. */
export function rowStoryRefusal(row: StoryRowInput): string | null {
  if (!row.mimeType.startsWith("video/")) return null;
  const duration = row.durationSec ?? null;
  const instagram =
    row.stories.instagram && row.platforms.includes("instagram") ? storyVideoLengthRefusal("instagram", duration) : null;
  const facebook =
    row.stories.facebook && row.platforms.includes("facebook_page")
      ? storyVideoLengthRefusal("facebook_page", duration)
      : null;
  return instagram ?? facebook;
}

/** Google options as Create starts them: an update with the workspace's default button. */
export function initialBulkGoogleMetadata(defaultButton: GoogleButton | null | undefined): GoogleBusinessPostMetadata {
  return defaultButton ? { postType: "update", button: defaultButton } : { postType: "update" };
}

/** The sentence POST /api/posts would refuse the batch's Google options with, or null. */
export function bulkGoogleMetadataError(metadata: GoogleBusinessPostMetadata): string | null {
  const parsed = parseGooglePostMetadata(metadata);
  return parsed.ok ? null : parsed.error;
}

/** Why this row is not sent on a press, beyond rowSendBlock: a Story it cannot be, or Google options the server refuses. */
export function bulkExtrasBlock(row: StoryRowInput & { googleError: string | null }): string | null {
  const story = rowStoryRefusal(row);
  if (story) return story;
  if (row.googleError && row.mimeType.startsWith("image/") && row.platforms.includes("google_business_profile")) {
    return row.googleError;
  }
  return null;
}

/** What building one row's body needs to know about the row. */
export interface BulkBodyRow {
  /** R105-A: the row's own id, sent as the post's key so the server creates it once. */
  id?: string;
  mimeType: string;
  blob: UploadedBlob;
  mediaItemId: string | null;
  caption: string;
  altText: string;
}

export interface BulkRowBodyInput {
  row: BulkBodyRow;
  platforms: Platform[];
  deferred: DeferredPostFields;
  workspaceId: string;
  youtubePrivacy: YouTubePostMetadata["privacyStatus"];
  googleMetadata: GoogleBusinessPostMetadata;
  stories: BulkStories;
  /** coverRequestFields for this row's video once its image is uploaded; {} for none. */
  coverFields: ReturnType<typeof coverRequestFields>;
}

/** One row's body: Create's upload or reuse body plus the fields Create adds beside it. */
export type BulkRowBody = (CreatePostRequest | CreatePostReuseRequest) & {
  clientKey?: string;
  altText?: string;
  instagramMetadata?: { placement: "story" | "both" };
  facebookMetadata?: { placement: "story" | "both" };
} & ReturnType<typeof coverRequestFields>;

/**
 * One row's POST /api/posts body: Create's builders (upload or Media reuse),
 * then the fields Create adds beside them (alt text, Story, cover).
 */
export function buildBulkRowBody(input: BulkRowBodyInput): BulkRowBody {
  const { row, platforms } = input;
  const isPhoto = row.mimeType.startsWith("image/");
  const isVideo = row.mimeType.startsWith("video/");
  const common = {
    baseCaption: row.caption,
    platforms,
    deferred: input.deferred,
    workspaceId: input.workspaceId,
    // The same field Create sends, for every row that goes to YouTube.
    youtubeMetadata: platforms.includes("youtube") ? { privacyStatus: input.youtubePrivacy } : undefined,
    // As Create: a Google photo post carries its options; a video goes to the gallery.
    googleMetadata: isPhoto && platforms.includes("google_business_profile") ? input.googleMetadata : undefined,
  };
  // A Media item is posted by id: the server reads it for this workspace only.
  const body = row.mediaItemId
    ? buildReusePostBody({ ...common, mediaItemId: row.mediaItemId })
    : buildUploadPostBody({ ...common, blob: row.blob });
  return {
    ...withPhotoDescriptions(body, isPhoto ? [row.altText] : []),
    // R105-A: asked twice (another tab, a Send again after a lost answer), the
    // server answers "already created" instead of posting twice.
    ...(row.id ? { clientKey: row.id } : {}),
    ...(input.stories.instagram && platforms.includes("instagram")
      ? { instagramMetadata: storyField(input.stories.instagram) }
      : {}),
    ...(input.stories.facebook && platforms.includes("facebook_page")
      ? { facebookMetadata: storyField(input.stories.facebook) }
      : {}),
    ...(isVideo ? input.coverFields : {}),
  };
}

/** What the browser reads from a video's metadata: its length and width (R88-P), each null when unknown. */
export interface VideoFacts {
  durationSec: number | null;
  width: number | null;
}

/** A video's length and width, read from its metadata in the browser; both null when it can't be read in time. */
export function readVideoFacts(source: File | string, timeoutMs = 10_000): Promise<VideoFacts> {
  return new Promise((resolve) => {
    const video = document.createElement("video");
    const objectUrl = typeof source === "string" ? null : URL.createObjectURL(source);
    // Called only after `timer` below is set: the video starts loading after it.
    const finish = (value: VideoFacts) => {
      clearTimeout(timer);
      video.removeAttribute("src");
      video.load();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      resolve(value);
    };
    const unknown: VideoFacts = { durationSec: null, width: null };
    video.preload = "metadata";
    video.muted = true;
    video.onloadedmetadata = () =>
      finish({
        durationSec: Number.isFinite(video.duration) ? video.duration : null,
        width: video.videoWidth > 0 ? video.videoWidth : null,
      });
    video.onerror = () => finish(unknown);
    const timer = setTimeout(() => finish(unknown), timeoutMs);
    video.src = objectUrl ?? (source as string);
  });
}

/** Where this browser keeps Add many's "Write captions with AI" choice (F7). */
export const AI_CAPTIONS_STORAGE_KEY = "vibe.bulkAiCaptions";

type ChoiceStorage = Partial<Pick<Storage, "getItem" | "setItem">>;

/**
 * Whether Add many writes captions with AI, as this browser last chose. On
 * unless it was turned off here; storage that is missing, blocked (reading
 * `window.localStorage` itself throws in some private windows) or holds
 * anything else reads as on.
 */
export function readAiCaptionsChoice(getStorage: () => ChoiceStorage | null | undefined): boolean {
  try {
    return getStorage()?.getItem?.(AI_CAPTIONS_STORAGE_KEY) !== "off";
  } catch {
    return true;
  }
}

/** Remembers the choice; a storage failure only means it is not remembered. */
export function saveAiCaptionsChoice(getStorage: () => ChoiceStorage | null | undefined, on: boolean): void {
  try {
    getStorage()?.setItem?.(AI_CAPTIONS_STORAGE_KEY, on ? "on" : "off");
  } catch {
    // Not remembered; the switch still works on this page.
  }
}

/** A chosen platform a row's file skips for a limit the publish step enforces, and why. */
export interface RowLimitSkip {
  platform: Platform;
  reason: string;
}

/**
 * R73-C A: the platforms a row goes to, judged by its kind of file
 * (platformsForRow) and then by the limits the publish step enforces (a
 * video's size and, R88-P, its length; a GIF's size on X; Pinterest's test
 * mode: platformSizeReason), the same rule Create uses. A size or length not
 * known yet skips nothing; the publish check still holds.
 */
export function rowPlatformsWithLimits(
  selected: readonly Platform[],
  row: { mimeType: string; sizeBytes: number | null; durationSec?: number | null },
  context: { stories: BulkStories; pinterestTestMode: boolean },
): { platforms: Platform[]; skipped: Platform[]; limitSkipped: RowLimitSkip[] } {
  const { platforms: byKind, skipped } = platformsForRow(selected, row.mimeType);
  const files = [{ mimeType: row.mimeType, sizeBytes: row.sizeBytes, durationSec: row.durationSec ?? null }];
  const sizeContext = {
    instagramStory: context.stories.instagram !== false,
    instagramStoryOnly: context.stories.instagram === true,
    pinterestTestMode: context.pinterestTestMode,
  };
  const platforms: Platform[] = [];
  const limitSkipped: RowLimitSkip[] = [];
  for (const platform of byKind) {
    const reason = platformSizeReason(platform, files, sizeContext);
    if (reason === null) platforms.push(platform);
    else limitSkipped.push({ platform, reason });
  }
  return { platforms, skipped, limitSkipped };
}

/** "Skips Google Business Profile (over Google's 75 MB video limit) for this file.", or null. */
export function limitSkippedLine(limitSkipped: readonly RowLimitSkip[]): string | null {
  if (limitSkipped.length === 0) return null;
  return `Skips ${limitSkipped.map(({ platform, reason }) => `${platformLabel(platform)} (${reason})`).join(", ")} for this file.`;
}

/** The platforms of a row that publish a Story only, so no caption (BulkStories: true is Story, "both" is Feed and Story). */
function storyOnlyPlatforms(platforms: readonly Platform[], stories: BulkStories): Platform[] {
  return platforms.filter(
    (platform) =>
      (platform === "instagram" && stories.instagram === true) || (platform === "facebook_page" && stories.facebook === true),
  );
}

/**
 * R88-P: the notes under an Add many row, each null when it has nothing to
 * say: the platforms that shorten its caption (Create's preview rule,
 * shortenedPlatforms, with the workspace footer), and Instagram's width note
 * for a video wider than it asks for.
 */
export function bulkRowNotes(input: {
  caption: string;
  mimeType: string;
  /** The video's width in pixels once read; null or absent while unknown. */
  videoWidth?: number | null;
  /** The platforms this row goes to (rowPlatformsWithLimits). */
  platforms: readonly Platform[];
  stories: BulkStories;
  footer?: CaptionFooterUser;
}): { shortened: string | null; width: string | null } {
  const shortened = shortenedLine(
    shortenedPlatforms({
      platforms: input.platforms,
      caption: input.caption,
      user: input.footer,
      storyOnly: storyOnlyPlatforms(input.platforms, input.stories),
    }),
  );
  const width =
    input.mimeType.startsWith("video/") && input.platforms.includes("instagram")
      ? instagramVideoWidthNote(input.videoWidth)
      : null;
  return { shortened, width };
}

/**
 * R88-P fix round 1: {@link bulkRowNotes} kept per row and worked out again only
 * when that row's own inputs change, so a keystroke in one row does not rebuild
 * every row's previews.
 */
export function bulkRowNotesCache(): (
  rowId: string,
  input: Parameters<typeof bulkRowNotes>[0],
) => ReturnType<typeof bulkRowNotes> {
  const kept = new Map<string, { key: string; notes: ReturnType<typeof bulkRowNotes> }>();
  return (rowId, input) => {
    const key = JSON.stringify([
      input.caption,
      input.mimeType,
      input.videoWidth ?? null,
      input.platforms,
      input.stories,
      input.footer ?? null,
    ]);
    const hit = kept.get(rowId);
    if (hit && hit.key === key) return hit.notes;
    const notes = bulkRowNotes(input);
    kept.set(rowId, { key, notes });
    return notes;
  };
}
