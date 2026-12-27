"use client";

import { useCallback, useState, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, Suspense } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { upload } from '@vercel/blob/client';
import { CAPTION_FAILED_MESSAGE, CAPTION_OFFLINE_MESSAGE, requestCaption } from "@/lib/captionRequest";
import { focusAfterPress } from "@/lib/focusAfter";
import { sendPostRequest, submitErrorText } from "@/lib/postSubmitFailure";
import { explainUploadFailure, uploadRouteUrl } from "@/lib/uploadFailure";
import { PlugZap, Sparkles } from "lucide-react";
import type { Platform } from "@prisma/client";
import {
  AddPhotosButton,
  AttachedPhotos,
  patchPhoto,
  PhotoDescriptionField,
  photoSetReady,
  preparePhotos,
  preparePickedPhoto,
  PreparingPhotosStatus,
  removeAllClearsCaption,
  selectedMediaOf,
  requestPhotoDescription,
  uploadPhotosInOrder,
  whereDescriptionGoes,
  withPhotoDescriptions,
  type AttachedPhoto,
} from "./composer/attached-photos";
import { useCaptionBox } from "./composer/useCaptionBox";
import { PlatformCaptionEditor } from "./composer/platform-caption-editor";
import { GooglePostBox, googleBoxOpensOnSubmit } from "./composer/google-post-box";
import { PlatformPreviewList } from "./composer/platform-preview";
import { PublishBar, type SubmitControlView } from "./composer/publish-bar";
import { TikTokConsentDeclaration, TikTokPostSettings } from "./tiktok-post-settings";
import { YOUTUBE_PRIVACY_LABELS, YouTubePostSettings } from "./youtube-post-settings";
import { youtubePrivacyFromWorkspace } from "@/lib/youtubePrivacy";
import { StoryPlacementSettings } from "./story-placement";
import { SetPostingTimesPrompt } from "./posting-times-prompt";
import { VideoCoverPicker } from "./video-cover-picker";
import { CaptionCounter } from "@/components/caption-counter";
import { Alert } from "@/components/ui/alert";
import { AnnouncedText } from "@/components/ui/announcer";
import { Button } from "@/components/ui/button";
import { LoadError } from "@/components/load-error";
import { buttonVariants } from "@/components/ui/buttonVariants";
import { Card } from "@/components/ui/card";
import { ConfirmDialog, ConfirmFailureShown } from "@/components/ui/dialog";
import { EmptyState } from "@/components/ui/empty-state";
import { fieldBaseClasses, Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { useToast } from "@/components/ui/toast";
import { CONNECTIONS_FAILED_TEXT, useConnections } from "@/hooks/useConnections";
import { useLeaveWarning } from "@/hooks/useLeaveWarning";
import { CREATE_LEAVE_MESSAGE, createLeaveLevel } from "@/lib/leaveWarning";
import {
  browserDraftStorage,
  clearCreateDraft,
  clearCreateDraftIfSavedAt,
  clearCreateDraftIfSent,
  createDraftKey,
  draftFileAgainText,
  draftMatchesSent,
  draftOfferText,
  draftToKeep,
  newCreateClientKey,
  readCreateDraft,
  saveCreateDraft,
  sweepCreateDrafts,
  type CreateDraft,
  type DraftMedia,
} from "@/lib/createDraft";
import { DraftOffer } from "@/components/composer/draft-offer";
import { publicAccountRefusalLine } from "@/lib/publicAccountRefusalLine";
import { generateBlobKey, uploadSizePayload } from "@/lib/blobKey";
import type { CaptionFooterUser } from "@/lib/captionFooter";
import { captionCounter, captionTooLongMessage } from "@/lib/captionLimits";
import { cn } from "@/lib/cn";
import { composerPublishConfirmCopy, type ComposerConfirmCopy } from "@/lib/composerConfirm";
import { deriveComposerGate } from "@/lib/composerGate";
import {
  composerSubmitOutcome,
  postDestination,
} from "@/lib/composerSubmitOutcome";
import {
  buildPhotosPostBody,
  buildReusePostBody,
  buildUploadPostBody,
  type CreatePostMediaRequest,
  type CreatePostRequest,
  type CreatePostReuseRequest,
  type DeferredPostFields,
} from "@/lib/createPostRequest";
import type { MediaItemDto } from "@/lib/mediaDto";
import { browserLanguage } from "@/lib/aiLanguage";
import { cleanPlatformOverrides, type PlatformOverrides } from "@/lib/platformOverrides";
import { googlePhoneNote, youtubeHashtagNote, youtubeTitleLine } from "@/lib/platformPreview";
import {
  addPhotos,
  MAX_POST_MEDIA,
  movePhoto,
  MULTI_PHOTO_MIME_TYPES,
  multiPhotoPlatformNotes,
  photoPickProblem,
  removePhoto,
} from "@/lib/postMedia";
import {
  KEEP_SCREEN_ON_MESSAGE,
  keepScreenOnWhileUploading,
  PrepareFileError,
  preparedTypeOf,
  prepareUploadFile,
} from "@/lib/prepareUploadFile";
import {
  INSTAGRAM_STORY_VIDEO_TOO_LARGE_REASON,
  instagramVideoWidthNote,
  platformAcceptsTextOnly,
  platformSizeReason,
  type SizeRuleContext,
  textPostsEnabled,
} from "@/lib/platformLimits";
import { shouldTakeSharedFile, takeSharedFile } from "@/lib/sharedFile";
import { addressHas, dropAddressParam } from "@/lib/addressParam";
import { TIKTOK_DISCLOSURE_INCOMPLETE_TEXT, tiktokPublishBlock } from "@/lib/tiktokPostRules";
import {
  composerPlacements,
  hasStoryPart,
  initialPlacements,
  queueEditorPlatforms,
  reconcilePlacement,
  storyOnlyCaptionNote,
  storyVideoLengthRefusal,
  type PlacementChoice,
} from "@/lib/storyPlacement";
import {
  PLATFORM_ORDER,
  platformLabel,
  SETTINGS_CONNECTIONS_HREF,
  TIKTOK_PRIVACY_LABELS,
} from "@/lib/platforms";
import { extractVideoFrames } from "@/lib/extractVideoFrames";
import { captureVideoFrame } from "@/lib/captureVideoFrame";
import { coverBlobPathname } from "@/lib/coverBlobPath";
import { coverRequestFields, type CoverChoice, type UploadedCoverImage } from "@/lib/videoCover";
import { VIDEO_LENGTH_WAITING_TEXT } from "@/lib/videoLengthText";
import { automaticRequestMayGo, coverUploadFailedText } from "@/app/posts/bulk/bulkExtras";
import {
  deriveComposerPlatforms,
  isTikTokPrivacyMissing,
  TEXT_POST_EMPTY_MESSAGE,
  TIKTOK_PRIVACY_REQUIRED_MESSAGE,
} from "@/lib/postTargets";
import {
  SCHEDULE_BUFFER_MS,
  SCHEDULED_TIME_TOO_SOON_MESSAGE,
  localDateTimeToUtcIso,
  localTimeZoneLabel,
  toDateTimeLocalValue,
} from "@/lib/scheduling";
import type {
  GoogleBusinessPostMetadata,
  TikTokPostMetadata,
  YouTubePostMetadata,
} from "@/server/platforms/types";
import { GOOGLE_LOCATION_NEEDED_MESSAGE, GOOGLE_LOCATION_REASON } from "@/lib/googleLocation";
import type { GoogleButton } from "@/lib/googlePostOptions";
import type { GoogleTypeMemory } from "./google-post-settings";
import {
  REPEAT_DEFAULT_COUNT,
  REPEAT_MAX_COUNT,
  REPEAT_MIN_COUNT,
  REPEAT_STORY_MESSAGE,
  REPEAT_X_NOTE,
  repeatSchedule,
  type RepeatInterval,
} from "@/lib/repeatSchedule";
import { withUtcDaySpan } from "@/lib/utcDaySpan";
import { nextFreeSlots } from "@/lib/postingSlots";
import { readScheduledTimes, type ScheduledTimes } from "@/lib/scheduledTimesRead";
import { withWorkspaceId } from "@/lib/workspaceChanged";

interface UploadedBlobInfo {
  url: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
}

// Roadmap Phase 5 — how the composer wants to publish. `now` is the original
// immediate flow; `schedule` sends a `scheduledFor` (UTC ISO); `draft` sends
// `draft: true`. Both deferred modes create no results / send no event now.
type PublishMode = "now" | "schedule" | "draft";

/**
 * R43 new-customer L4, R44 L2: a failure of an automatic caption (written
 * when a file is added) says the caption wasn't written before its sentence,
 * except a lost answer, which can't say that (R44 review L1). R57
 * publishing-flow L5: the sentence can start with a co-owner's name (#284),
 * so its case is never changed.
 */
export function automaticCaptionRefusedText(routeSentence: string): string {
  return `No caption was written. ${routeSentence}`;
}

/** R111-N: the banner when the post's key had made a post already (Add many says it the same way). */
export type AlreadyCreatedView = {
  title: string;
  text: string;
  /** Where to follow the post. Activity's All posts lists every post, a cancelled one too. */
  href: "/queue" | "/activity";
  problem: boolean;
};

const ALREADY_CREATED_LEAD = "This post was already created, from another tab or an earlier try, so nothing new was made.";

/**
 * R111-N: POST /api/posts answered `alreadyCreated` (server/jobs/postClientKey.ts):
 * the post as it is stored (its status, its time, held for approval), never
 * the kind of the press that asked again. Null for any other answer.
 */
export function alreadyCreatedView(body: unknown): AlreadyCreatedView | null {
  if (typeof body !== "object" || body === null || (body as { alreadyCreated?: unknown }).alreadyCreated !== true) return null;
  const existing = (body as { existing?: { status?: unknown; scheduledFor?: unknown; awaitingApproval?: unknown } }).existing;
  const at = typeof existing?.scheduledFor === "string" ? new Date(existing.scheduledFor) : null;
  const when = at && !Number.isNaN(at.getTime()) ? postTimeText(at) : null;
  const view = (title: string, text: string, href: AlreadyCreatedView["href"], problem = false) => ({
    title,
    text: `${ALREADY_CREATED_LEAD} ${text}`,
    href,
    problem,
  });
  if (existing?.awaitingApproval === true) {
    return view("Sent for approval", "It is waiting for an owner's approval. Follow it in the Queue.", "/queue");
  }
  switch (existing?.status) {
    case "draft":
      return view("Saved as a draft", "It is saved as a draft. Publish or schedule it from the Queue.", "/queue");
    case "scheduled":
      return view(
        "Scheduled",
        `${when ? `It is scheduled for ${when}.` : "It is scheduled."} Edit or cancel it from the Queue until then.`,
        "/queue",
      );
    case "pending":
    case "in_progress":
      return view("Publishing", "It is being published now. Per-platform results appear in Activity.", "/activity");
    case "completed":
      return view("Published", "It was published. See the results in Activity.", "/activity");
    case "failed":
      return view("Had a problem", "It had a problem. Open Activity to see why and what to do next.", "/activity", true);
    case "cancelled":
      return view("Cancelled", "It was cancelled, so it won't publish. To post it, write it again as a new post.", "/activity");
    default:
      return view("Already created", "Find it in the Queue or in Activity.", "/queue");
  }
}

/**
 * The banner after Post. R57 publishing-flow-2 L1: a repeating schedule made
 * `seriesCount` posts (the answer's series.count), so it says how many; L2:
 * Post now goes to the platforms ticked, not every connected one.
 */
export function submittedBanner(args: {
  mode: PublishMode;
  awaitingApproval: boolean;
  seriesCount: number | null;
}): { title: string; text: string } {
  const series = args.seriesCount !== null && args.seriesCount > 1 ? args.seriesCount : null;
  if (args.awaitingApproval) {
    return {
      title: "Sent for approval",
      text: series
        ? `${series} posts sent for approval. An owner will review each one before anything publishes. You can follow their status in the Queue.`
        : "An owner will review it before anything publishes. You can follow its status in the Queue.",
    };
  }
  if (args.mode === "draft") {
    return { title: "Draft saved", text: "Your draft is saved. Publish or schedule it any time from the Queue." };
  }
  if (args.mode === "schedule") {
    return series
      ? {
          title: "Posts scheduled",
          text: `${series} posts scheduled. We'll publish each one at its own time or up to about 10 minutes after. Edit or cancel them from the Queue until then.`,
        }
      : {
          title: "Post scheduled",
          text: "We'll publish this at the time you chose or up to about 10 minutes after. Edit or cancel it from the Queue until then.",
        };
  }
  return {
    title: "Publishing now",
    text: "We're publishing to the platforms you chose. Per-platform results appear in Activity.",
  };
}

/**
 * Posts without a photo (2026-11-10): the page is writing a text post when no
 * file is attached and no library item is still loading (`?mediaItemId=`).
 */
/**
 * R29 publishing L3: "Use a different file instead" drops the reused item's
 * own captions, but a caption the person changed or added stays, as a new
 * pick and Remove all keep the text.
 */
export function captionsAfterReuseDismissed(
  item: { baseCaption: string | null; perPlatformOverrides: unknown },
  caption: string,
  overrides: PlatformOverrides | null,
): { caption: string; overrides: PlatformOverrides | null } {
  const own = (item.perPlatformOverrides ?? {}) as Partial<Record<Platform, unknown>>;
  const kept = Object.fromEntries(
    Object.entries(overrides ?? {}).filter(([platform, text]) => text !== own[platform as Platform]),
  ) as PlatformOverrides;
  return {
    caption: caption === (item.baseCaption ?? "") ? "" : caption,
    overrides: Object.keys(kept).length > 0 ? kept : null,
  };
}

/**
 * R36 new-customer L3: a file reused from Media, as the blob the caption and
 * photo description routes take (its own stored address).
 */
export function reusedItemBlob(item: {
  storageLocation: string;
  originalFilename: string;
  mimeType: string;
  sizeBytes: number;
}): UploadedBlobInfo {
  return { url: item.storageLocation, filename: item.originalFilename, mimeType: item.mimeType, sizeBytes: item.sizeBytes };
}

/**
 * What "Caption from media" captions: the cover of a photo set, a fresh
 * upload's blob, or a reused item's own (R36 new-customer L3). No blob: greyed.
 */
export function captionFromMediaSource(state: {
  photoSet: ReadonlyArray<{ blob: UploadedBlobInfo | null; file: File }>;
  uploadedBlob: UploadedBlobInfo | null;
  reuseItem: Parameters<typeof reusedItemBlob>[0] | null;
}): { blob: UploadedBlobInfo | null; file?: File } {
  if (state.photoSet.length > 0) return { blob: state.photoSet[0].blob, file: state.photoSet[0].file };
  if (state.reuseItem) return { blob: reusedItemBlob(state.reuseItem) };
  return { blob: state.uploadedBlob };
}

/**
 * R36 lead second look: the "Caption from media" busy state belongs to the
 * latest request (a press, a pick, its automatic caption). `start` takes it,
 * `end` gives it back only if no newer request took it since, and `stop` (a
 * cleared pick, "Use a different file") ends it whoever holds it.
 */
export function captionBusyTracker(setBusy: (busy: boolean) => void) {
  let latest = 0;
  return {
    start(): number {
      latest += 1;
      setBusy(true);
      return latest;
    },
    end(token: number): void {
      if (token === latest) setBusy(false);
    },
    stop(): void {
      latest += 1;
      setBusy(false);
    },
  };
}

/**
 * R30 new-customer L1: the item from ?mediaItemId= can arrive after the person
 * started typing. Its captions fill only the boxes still as they started
 * (empty); a box the person changed stays, the rule of captionsAfterReuseDismissed.
 */
export function captionsAfterReuseLoaded(
  item: { baseCaption: string | null; perPlatformOverrides: unknown },
  caption: string,
  overrides: PlatformOverrides | null,
): { caption: string; overrides: PlatformOverrides | null } {
  const own = (item.perPlatformOverrides ?? {}) as PlatformOverrides;
  const typed = Object.fromEntries(Object.entries(overrides ?? {}).filter(([, text]) => text !== "")) as PlatformOverrides;
  const merged = { ...own, ...typed };
  return {
    caption: caption === "" ? (item.baseCaption ?? "") : caption,
    overrides: Object.keys(merged).length > 0 ? merged : null,
  };
}

/**
 * R29 pages L6: on the page from the first render; only its text changes.
 * R30 lead review: kept in a variable that the composer's gates render, so it
 * is read through the announcer (components/ui/announcer.tsx).
 */
export function LibraryFileStatus({ loading }: { loading: boolean }) {
  return <AnnouncedText className="sr-only" text={loading ? "Loading the file from your library…" : ""} />;
}

/**
 * R30 PP2: the line for a press on an untouched form. The form is one of the
 * composer's four views, so the region sits with LibraryFileStatus as the
 * first children of every view and stays mounted; the copy by the button is
 * for the eye only.
 */
export function UntouchedSubmitStatus({ message }: { message: string | null }) {
  // R30 lead review: read through the announcer, as LibraryFileStatus.
  return <AnnouncedText className="sr-only" text={message ?? ""} />;
}

export function hasNoFile(state: {
  reuseLoading: boolean;
  hasReuseItem: boolean;
  hasUploadFile: boolean;
  photoCount: number;
  /** A single pick still being prepared (HEIC conversion, shrinking) is a file. */
  preparingFile?: boolean;
  /** A file shared into the app (?shared=1) that has not arrived yet is a file. */
  sharedFilePending?: boolean;
}): boolean {
  return (
    !state.preparingFile &&
    !state.sharedFilePending &&
    !state.reuseLoading &&
    !state.hasReuseItem &&
    !state.hasUploadFile &&
    state.photoCount === 0
  );
}

/**
 * The page is writing a text post: no file, and posts without a photo are
 * switched on (platformLimits.ts textPostsEnabled). Switched off, the page is
 * exactly the one where a file is required.
 */
export function isTextPostMode(
  state: Parameters<typeof hasNoFile>[0],
  /** The switch value; the form passes the one read at load. Absent: read it now. */
  enabled?: boolean,
): boolean {
  return (enabled ?? textPostsEnabled()) && hasNoFile(state);
}

/**
 * Which page the person sees. "untouched" (no file and no text anywhere) looks
 * like the page with a file: the main thing people do there is add a photo, so
 * greying out the photo platforms before anything is written reads wrong.
 */
export type ComposerPageState = "untouched" | "text" | "file";

export function composerPageState(
  state: Parameters<typeof hasNoFile>[0] & {
    caption: string;
    overrides: PlatformOverrides | null;
    connected: readonly Platform[];
    deselected: ReadonlySet<Platform>;
  },
  enabled?: boolean,
): ComposerPageState {
  if (!isTextPostMode(state, enabled)) return "file";
  // A platform's own caption is text only where it would be sent: a connected,
  // ticked platform that takes text alone. Instagram's would make a text post
  // that greys Instagram out and hides its box; an unticked X's caption is not
  // on the page, so nothing would say why the page is a text post.
  const hasText =
    state.caption.trim() !== "" ||
    (Object.entries(state.overrides ?? {}) as [Platform, string | undefined][]).some(
      ([platform, text]) =>
        platformAcceptsTextOnly(platform) &&
        state.connected.includes(platform) &&
        !state.deselected.has(platform) &&
        (text ?? "").trim() !== "",
    );
  return hasText ? "text" : "untouched";
}

export const UNTOUCHED_SUBMIT_MESSAGE = "Add a photo or video, or write the text of your post.";
/** Where no connected platform takes text alone, offering text would lead nowhere. */
export const UNTOUCHED_FILE_ONLY_MESSAGE = "Add a photo or video.";

/**
 * No connected platform takes text alone, so a post without a photo or video
 * can go nowhere. The untouched sentence and the lost-file stop both read this.
 */
export function textGoesNowhere(connected: readonly Platform[]): boolean {
  return connected.length > 0 && !connected.some(platformAcceptsTextOnly);
}

export const MEDIA_OPTIONAL_HINT =
  "Optional: without a file the post is text only, for Facebook, X, LinkedIn and Google.";

/**
 * The Media field's hint, or null. Where no connected platform takes text
 * alone, the file is not optional: a press without one is refused.
 */
export function mediaOptionalHint(state: { noFile: boolean; connected: readonly Platform[] }): string | null {
  if (!state.noFile || textGoesNowhere(state.connected)) return null;
  return MEDIA_OPTIONAL_HINT;
}

/** The sentence by the button after a press on the untouched page, or null. */
export function untouchedSubmitMessage(state: {
  untouched: boolean;
  pressed: boolean;
  connected: readonly Platform[];
}): string | null {
  if (!state.untouched || !state.pressed) return null;
  return textGoesNowhere(state.connected) ? UNTOUCHED_FILE_ONLY_MESSAGE : UNTOUCHED_SUBMIT_MESSAGE;
}

/**
 * Does this press count as a try for the platform-list alert? Not on the
 * untouched page: the post was not written yet, so the first letter typed
 * after it must not bring up a red line.
 */
export function pressCountsAsTry(pageState: ComposerPageState): boolean {
  return pageState !== "untouched";
}

/**
 * What the page shows for its state. The form takes all of it from here, so
 * which of these wait for text (only a text post greys out the photo platforms,
 * shows the notice and renames the button) is decided, and tested, in one place.
 */
export function composerPageView(input: {
  pageState: ComposerPageState;
  connected: readonly Platform[];
  deselected: ReadonlySet<Platform>;
  mimeType: string | null;
  /** Every photo's type, in order, for a post with several (R21 platform-clients M1). */
  mimeTypes?: readonly string[];
  /** The single file's size in bytes; null or absent when unknown or for a photo set (never refused by size). */
  sizeBytes?: number | null;
  /** R88-P: the single video's measured length in seconds; null or absent while unknown. */
  durationSec?: number | null;
  /** A Story on Instagram, Pinterest's test mode: what the size rule also depends on. */
  sizeContext?: SizeRuleContext;
  /** Google is connected with no business location chosen, so it can't be posted to. */
  googleNeedsLocation?: boolean;
  mode: PublishMode;
  loading: boolean;
  triedSend: boolean;
}) {
  const textPage = input.pageState === "text";
  const media = input.mimeTypes && input.mimeTypes.length > 1 ? input.mimeTypes : input.mimeType;
  const derived = deriveComposerPlatforms(input.connected, input.deselected, media, {
    noFile: textPage,
  });
  // R73-C: a limit the publish step enforces (a video's size, Pinterest's test
  // mode) greys the platform with its reason, after any format reason, so the
  // post is never sent there to be refused.
  const sizedFiles = textPage
    ? []
    : (typeof media === "string" ? [media] : (media ?? [])).map((mimeType, index) => ({
        mimeType,
        sizeBytes: index === 0 && typeof media === "string" ? input.sizeBytes : null,
        durationSec: index === 0 && typeof media === "string" ? input.durationSec : null,
      }));
  const choices = derived.choices.map((choice) => {
    if (input.googleNeedsLocation && choice.platform === "google_business_profile") {
      return { ...choice, checked: false, disabledReason: GOOGLE_LOCATION_REASON };
    }
    if (choice.disabledReason !== null) return choice;
    const sizeReason = platformSizeReason(choice.platform, sizedFiles, input.sizeContext);
    return sizeReason === null ? choice : { ...choice, checked: false, disabledReason: sizeReason };
  });
  const selected = choices.filter((choice) => choice.checked).map((choice) => choice.platform);
  const allDisabled = choices.every((choice) => choice.disabledReason !== null);
  return {
    /** No file (switch on): the lost-file notice and the rest keep reading this. */
    noFile: input.pageState !== "file",
    untouched: input.pageState === "untouched",
    choices,
    selected,
    allDisabled,
    /**
     * Instagram is greyed only because its Story part is too large: the Feed or
     * Story choice stays, ticked or not, so Feed can always lift it (R73-C fix
     * round 1: unticked, it was locked greyed with the choice hidden).
     */
    instagramStoryTooLarge: choices.some(
        (choice) => choice.platform === "instagram" && choice.disabledReason === INSTAGRAM_STORY_VIDEO_TOO_LARGE_REASON,
      ),
    platformAlert: platformListAlert({
      selectedCount: selected.length,
      allDisabled,
      noFile: textPage,
      triedSend: input.triedSend,
      googleNeedsLocation: input.googleNeedsLocation,
    }),
    textNotice: textOnlyNotice({ noFile: textPage, connected: input.connected, deselected: input.deselected, selected }),
    buttonLabel: submitButtonLabel({ mode: input.mode, noFile: textPage, loading: input.loading }),
    // Untouched, the page may still get a file: X's note stays as with one.
    repeatNote: repeatCautionNote({ noFile: textPage, xSelected: selected.includes("x") }),
  };
}

/**
 * The first decisions of a press, in the form's order: a fresh lost-file notice
 * stops it (the notice speaks), then a file still on its way (its wait
 * sentence), then the untouched page (the sentence by the button). Null: go on.
 * The lost-file stop guards against posting without the file by mistake, and
 * its toast offers to post without it. Where that offer could not come true the
 * press goes on as if no notice showed: on an untouched page nothing can be
 * posted (R52 L2), and where no connected platform takes text alone the press
 * reaches the refusal that names why (R53 L1).
 */
export function submitFirstStep(state: {
  pageState: ComposerPageState;
  /** The lost-file notice as shown: "none" when it is not on the page. */
  fileLost: FileLostNotice;
  /** fileSubmitBlock for a single pick or a shared file still on its way, or null. */
  fileBlock: string | null;
  connected: readonly Platform[];
}):
  | { stop: "file-lost" | "untouched" | null; countsAsTry: boolean }
  | { stop: "wait"; message: string; countsAsTry: boolean } {
  const countsAsTry = pressCountsAsTry(state.pageState);
  const withoutItCanGo = state.pageState !== "untouched" && !textGoesNowhere(state.connected);
  if (withoutItCanGo && fileLostBlocksSubmit(state.fileLost)) return { stop: "file-lost", countsAsTry };
  if (state.fileBlock) return { stop: "wait", message: state.fileBlock, countsAsTry };
  if (state.pageState === "untouched") return { stop: "untouched", countsAsTry };
  return { stop: null, countsAsTry };
}

/**
 * Is a file shared into the Android app still on its way? The page was opened
 * with ?shared=1 and the take has not finished (attached, or found nothing).
 */
export function sharedFileOnItsWay(sharedParam: string | null, settled: boolean): boolean {
  return sharedParam === "1" && !settled;
}

/**
 * The caution under Repeat. A repeating text post sends the same text each
 * time, which platforms may refuse; X's own line is added whenever X is ticked.
 */
export function repeatCautionNote(state: { noFile: boolean; xSelected: boolean }): string | null {
  const textNote = state.noFile
    ? "Platforms may refuse a post whose text is the same as a recent one. Change the text of each repeat in the Queue."
    : null;
  const xNote = state.xSelected ? REPEAT_X_NOTE : null;
  return [textNote, xNote].filter(Boolean).join(" ") || null;
}

/**
 * The line under the platform list when nothing is selected, or null. For a text
 * post whose connected platforms all need a file it waits until the person tries
 * to send: on load it would be a red alert about a post nobody has written yet.
 */
export function platformListAlert(state: {
  selectedCount: number;
  allDisabled: boolean;
  noFile: boolean;
  triedSend: boolean;
  googleNeedsLocation?: boolean;
}): string | null {
  if (state.selectedCount > 0) return null;
  if (!state.allDisabled) return "Select at least one platform.";
  if (state.googleNeedsLocation) return GOOGLE_LOCATION_NEEDED_MESSAGE;
  if (!state.noFile) return "None of your connected platforms can publish this media.";
  return state.triedSend ? "None of your connected platforms can publish a post without a photo or video." : null;
}

/** "X", "X and LinkedIn", "Facebook Page, X and LinkedIn". */
function joinNames(names: readonly string[]): string {
  if (names.length <= 1) return names.join("");
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/**
 * The submit button's text. In text mode it says plainly that the post has no
 * photo; with a file it is exactly what it was.
 */
export function submitButtonLabel(state: { mode: PublishMode; noFile: boolean; loading: boolean }): string {
  if (state.loading) {
    return state.mode === "draft" ? "Saving…" : state.mode === "schedule" ? "Scheduling…" : "Publishing…";
  }
  if (state.noFile) {
    return state.mode === "draft"
      ? "Save draft without a photo"
      : state.mode === "schedule"
        ? "Schedule without a photo"
        : "Publish without a photo";
  }
  return state.mode === "draft" ? "Save draft" : state.mode === "schedule" ? "Schedule post" : "Publish post";
}

/**
 * R39 new-customer M1: what the confirmation says when the captions changed
 * while it was open, in the words of what it confirms (lead review): it
 * confirms Publish now, or Schedule for a text post.
 */
export function captionsChangedMessage(mode: PublishMode, part: "caption" | "description" = "caption"): string {
  const again = mode === "schedule" ? "schedule again" : "publish again";
  if (part === "description") {
    return `A photo description changed while this was open. Press Cancel, read the descriptions, then ${again}.`;
  }
  return `The caption changed while this was open. Press Cancel, read the caption, then ${again}.`;
}

/**
 * R40 publishing L3: everything the AI can write into the post, as the post
 * would send it: the caption, the platforms' captions and the photo
 * descriptions. The confirmation is opened on one; see postTextChangedSince.
 */
export interface PostText {
  caption: string;
  overrides: PlatformOverrides | null;
  descriptions: ReadonlyArray<string | undefined>;
}

/**
 * R39 new-customer M1: the confirmation shows no caption, so it sends only the
 * post text it was opened on. A late AI answer that changed it since then
 * makes it refuse; this says which part changed (null: none).
 */
export function postTextChangedSince(at: PostText | null, now: PostText): "caption" | "description" | null {
  if (at === null) return null;
  if (at.caption !== now.caption || JSON.stringify(at.overrides ?? {}) !== JSON.stringify(now.overrides ?? {})) {
    return "caption";
  }
  return JSON.stringify(at.descriptions) !== JSON.stringify(now.descriptions) ? "description" : null;
}

/**
 * The submit control as the form's button and the phone's publish bar both
 * show it, so the two never disagree. Disabled for exactly what disabled the
 * form's button before (M1); the reason is the first sentence the page
 * already shows for why a press will not send.
 */
export function submitControl(input: {
  /** composerPageView's buttonLabel. */
  buttonLabel: string;
  loading: boolean;
  /** The main caption; over the cap it disables the button (captionCounter). */
  caption: string;
  tiktokBlock: string | null;
  /** fileSubmitBlock, or null. */
  fileBlock: string | null;
  untouchedMessage: string | null;
  platformAlert: string | null;
  /** R31 pages A1: the form's error line (a refused press), shown by the bar's button too. */
  pageError: string | null;
  /** R39 new-customer M1: an AI request is writing into the post: its wait sentence (useCaptionBox.aiWait), else null. */
  aiWait: string | null;
}): SubmitControlView {
  const counter = captionCounter(input.caption);
  // What disables the button, in the order the bar has always named them.
  const disablingReason =
    (counter.over ? `Caption is too long: ${counter.label} characters.` : null) ??
    (input.tiktokBlock ? `TikTok: ${input.tiktokBlock}` : null) ??
    input.fileBlock ??
    input.aiWait;
  // R31 lead review: the form's line shows only while the button is enabled,
  // so an old line never hides what disables it now.
  const reason =
    input.untouchedMessage ??
    (disablingReason === null ? input.pageError : null) ??
    input.platformAlert ??
    disablingReason;
  const view = {
    label: input.buttonLabel,
    loading: input.loading,
    disabled: counter.over || input.tiktokBlock !== null || input.fileBlock !== null,
    reason,
  };
  // Kept apart so the line above stays byte-identical (it is a frozen line).
  return input.aiWait !== null ? { ...view, disabled: true } : view;
}

/**
 * TikTok's declaration for the phone's publish bar, or null. TikTok's
 * guideline 4 puts it right before the button pressed, and below md that is
 * the bar's (fix round 1): a scheduled post with a file has no dialog to carry it.
 */
export function barTikTokDeclaration(state: {
  selected: readonly Platform[];
  brandedContent: boolean;
}): { brandedContent: boolean } | null {
  return state.selected.includes("tiktok") ? { brandedContent: state.brandedContent } : null;
}

/**
 * The line above the buttons in text mode, built from the actual selection:
 * where the text goes, and which platforms that need a file are skipped (the
 * connected ones the person has not unticked). Null with a file, or when no
 * platform can take the post (the submit then says why).
 */
export function textOnlyNotice(state: {
  noFile: boolean;
  connected: readonly Platform[];
  deselected: ReadonlySet<Platform>;
  selected: readonly Platform[];
}): string | null {
  if (!state.noFile || state.selected.length === 0) return null;
  const goes = `This post has no photo or video. It goes to ${joinNames(state.selected.map(platformLabel))} as text only.`;
  const skipped = state.connected.filter(
    (platform) => !platformAcceptsTextOnly(platform) && !state.deselected.has(platform),
  );
  if (skipped.length === 0) return goes;
  const verb = skipped.length === 1 ? "needs a photo or video and is skipped." : "need a photo or video and are skipped.";
  return `${goes} ${joinNames(skipped.map(platformLabel))} ${verb}`;
}

/** Does this press ask first? Publish always; Schedule for a text post only; a draft never. */
export function needsSubmitConfirm(state: { mode: PublishMode; noFile: boolean }): boolean {
  if (state.mode === "now") return true;
  return state.mode === "schedule" && state.noFile;
}

/** The confirmation of a text post: the usual copy for Publish, plus the line. */
export function textPostConfirmCopy(input: {
  mode: "now" | "schedule";
  holdsForApproval: boolean;
  /** Display labels of the selected platforms, in order. */
  platforms: string[];
  notice: string | null;
  /** The chosen time as the person reads it; Schedule only. */
  whenText: string | null;
  /** How many posts a repeating post creates in all; absent or 1 when it does not repeat. */
  repeatCount?: number;
}): ComposerConfirmCopy & { notice: string | null } {
  if (input.mode === "now") {
    const base = composerPublishConfirmCopy({ holdsForApproval: input.holdsForApproval, platforms: input.platforms });
    return {
      ...base,
      notice: input.notice,
      confirmText: input.holdsForApproval ? base.confirmText : "Publish without a photo",
    };
  }
  const when = input.whenText ? ` ${input.whenText}` : "";
  // The dialog names the first time; a repeating post says how many more follow.
  const more = (input.repeatCount ?? 1) - 1;
  const repeats = more > 0 ? `, then repeats ${more} more ${more === 1 ? "time" : "times"}` : "";
  if (input.holdsForApproval) {
    return {
      title: "Submit for approval?",
      lead: `An owner will review this post before it publishes${when} to ${joinNames(input.platforms)}${repeats}.`,
      notice: input.notice,
      trail: null,
      confirmText: "Submit for approval",
    };
  }
  return {
    title: "Schedule without a photo?",
    lead: `It publishes${when} to ${joinNames(input.platforms)}${repeats}.`,
    notice: input.notice,
    trail: null,
    confirmText: "Schedule without a photo",
  };
}

/**
 * G1 review: what the confirmation shows about chosen platforms a "Post now"
 * could not send (lib/composerSubmitOutcome.ts `notSent`). Nothing sent: a
 * warning in place of the green confirmation. Some sent: one more line in it.
 */
export function notSentBanner(
  notSent: { allFailed: boolean; text: string } | null,
): { kind: "warning"; title: string; text: string } | { kind: "line"; text: string } | null {
  if (!notSent) return null;
  return notSent.allFailed
    ? { kind: "warning", title: "Not posted", text: notSent.text }
    : { kind: "line", text: notSent.text };
}

/** The chosen schedule time as the confirmation says it, or null when none is valid. */
export function scheduleWhenText(scheduledForLocal: string): string | null {
  const iso = localDateTimeToUtcIso(scheduledForLocal);
  if (!iso) return null;
  return postTimeText(new Date(iso));
}

/** A post's time as Create says it. */
function postTimeText(at: Date): string {
  return at.toLocaleString(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

/**
 * The toast of a press stopped by a fresh lost-file notice. It names no place
 * on the page: on a phone the button is in the bar, far from the notice.
 */
export const FILE_LOST_PRESS_TOAST =
  "Nothing was sent: the photo or video could not be added. Add it again, or press the button again to post without it.";

/** Shown, until a file is attached or dismissed, when a file went away by itself. */
export const FILE_LOST_MESSAGE = "The photo or video could not be added. Add it again, or continue without one.";
/** The notice where no connected platform takes text alone: going on without the file can go nowhere (R53 L1). */
export const FILE_LOST_FILE_ONLY_MESSAGE = "The photo or video could not be added. Add it again.";
/** R55 new-customer L2: said at once when a share brought no file, as a failed library load is. */
export const SHARE_LOST_TOAST = "The shared photo or video didn't arrive. Add it again.";

/** The lost-file notice's sentence: it offers to go on without the file only where that can be sent. */
export function fileLostMessage(connected: readonly Platform[]): string {
  return textGoesNowhere(connected) ? FILE_LOST_FILE_ONLY_MESSAGE : FILE_LOST_MESSAGE;
}

/**
 * The "file went away" notice: none, fresh (not yet pressed past), or seen (the
 * person pressed once with it showing). A toast fades; this stays, because the
 * caption stays and the page is now in text mode.
 */
export type FileLostNotice = "none" | "fresh" | "seen";

/** Why the file went away. A pick refused for the file itself is a "refused" event instead. */
export type FileLostReason = "prepare-failed" | "library-failed" | "photos-failed" | "share-failed";

/**
 * R51 new-customer L1-L2: a single pick refused for the file itself (over 512
 * MB, empty). Choosing it again can never work, so it is not a lost file: no
 * notice, no stopped press (the "without a photo" button and the confirm
 * dialog already say what goes out), only its own line until nextRefusedFile clears it.
 */
export type RefusedFile = { name: string; message: string };

/**
 * R52 fix review: the failed file's own line, carried on a loss that has one
 * (several photos where one could not be prepared). It belongs to the notice,
 * not to the form's error line; name is null when the sentence names the file.
 */
export type LostFile = { name: string | null; message: string };

export type FileLostEvent =
  | { type: "lost"; reason: FileLostReason; file?: LostFile }
  /** A newer refusal replaces the lost-file notice, as a newer loss replaces the refusal. */
  | { type: "refused"; file: RefusedFile }
  | { type: "attached" }
  | { type: "dismissed" }
  /** The form emptied by the person or after a post was saved: a new post starts clean. */
  | { type: "reset" }
  | { type: "pressed" };

export function nextFileLostNotice(current: FileLostNotice, event: FileLostEvent): FileLostNotice {
  if (event.type === "lost") return "fresh";
  if (event.type === "attached" || event.type === "dismissed" || event.type === "reset" || event.type === "refused") {
    return "none";
  }
  return current === "fresh" ? "seen" : current;
}

/**
 * The refused file's line. Only something that changes the file clears it: a
 * file, photos or a library item attached, Remove all or a saved post (reset),
 * or a newer refusal or loss. A press, Improve caption or another error leaves it.
 */
export function nextRefusedFile(current: RefusedFile | null, event: FileLostEvent): RefusedFile | null {
  if (event.type === "refused") return event.file;
  if (event.type === "pressed" || event.type === "dismissed") return current;
  return null;
}

/** The failed file's line: set by its loss, cleared exactly when the notice is; a press keeps it. */
export function nextLostFile(current: LostFile | null, event: FileLostEvent): LostFile | null {
  if (event.type === "lost") return event.file ?? null;
  if (event.type === "pressed") return current;
  return null;
}

/** The failed file's line as shown beside the notice. */
export function lostFileLine(file: LostFile): string {
  return file.name ? refusedFileLine({ name: file.name, message: file.message }) : file.message;
}

/** The refused file's line: what happened to which file, then the refusal's own step. */
export function refusedFileLine(file: RefusedFile): string {
  return `${file.name} wasn't added. ${file.message}`;
}

export function fileLostNoticeShown(state: FileLostNotice): boolean {
  return state !== "none";
}

/**
 * Photos that could not be prepared take a file away only when nothing stays
 * attached: added beside photos that stay, nothing went away and no notice is due.
 */
export function photosFailureLosesFile(input: { attachedBefore: number }): boolean {
  return input.attachedBefore === 0;
}

type JudgedPhoto = { file: { name: string; type: string; size: number }; status: string };

/**
 * A photo's type for the platform list. One still "preparing" holds the picked
 * file (a Windows HEIC reads "", a big WebP is re-encoded), so it is judged by
 * the type it will have (preparedTypeOf); a prepared one by its own (R22 M1).
 */
function judgedPhotoType(photo: JudgedPhoto): string {
  return photo.status === "preparing" ? preparedTypeOf(photo.file) : photo.file.type;
}

/**
 * Every attached photo's type, in order, as one key, so "photo N" is always
 * the photo's real place (R22 L4) and the list only changes when a type or
 * the order does.
 */
export function photoSetTypeKeyOf(photos: readonly JudgedPhoto[]): string {
  return photos.map(judgedPhotoType).join(" ");
}

/** The one type the page is judged on: the first photo's, or, with no photo set, the single file's. */
export function judgedMimeType(photos: readonly JudgedPhoto[], activeMimeType: string | null): string | null {
  return photos.length > 0 ? judgedPhotoType(photos[0]) : activeMimeType;
}

/** The first press while the notice is fresh stops there, before any dialog. */
export function fileLostBlocksSubmit(state: FileLostNotice): boolean {
  return state === "fresh";
}

/** The switch read once per page load, so rendering calls no function the compiler cannot see into. */
const TEXT_POSTS_ON = textPostsEnabled();

/** What happens to a single pick: picked, cleared (or replaced by photos), or prepared (or failed). */
export type PickEvent = { type: "pick"; selection: number } | { type: "clear" } | { type: "settled"; selection: number };

/**
 * The pick still being prepared, or null. Only the latest pick counts: an older
 * one settling after a newer pick, or after the pick was cleared, changes nothing.
 */
export function nextPreparingPick(current: number | null, event: PickEvent): number | null {
  if (event.type === "pick") return event.selection;
  if (event.type === "clear") return null;
  return current === event.selection ? null : current;
}

/** A single pick still being prepared and the type it will have (preparedTypeOf). */
export type PickJudgment = { selection: number; mimeType: string } | null;

/**
 * The type the platform list judges a single pick on while it prepares (R22
 * second review): uploadFile is set only once it is ready. Ends with the pick,
 * ready or failed, or a clear; an older pick settling changes nothing. Feeds
 * composerPageView only, never activeMimeType.
 */
export function nextPickJudgment(
  current: PickJudgment,
  event: { type: "pick"; selection: number; file: File } | { type: "clear" } | { type: "settled"; selection: number },
): PickJudgment {
  if (event.type === "pick") return { selection: event.selection, mimeType: preparedTypeOf(event.file) };
  if (event.type === "clear") return null;
  return current?.selection === event.selection ? null : current;
}

/** R31 publishing L7: a file from Media (?mediaItemId) is still loading. */
export const LIBRARY_FILE_WAIT_MESSAGE =
  "Wait until the file from your library has loaded, then press the button again.";
/** A press with a file expected and none attached. */
export const CHOOSE_FILE_MESSAGE = "Please choose a file to upload.";

/** Why the file side of the form cannot be sent yet, or null. The submit buttons are disabled while it is set. */
export function fileSubmitBlock(state: {
  preparingFile: boolean;
  preparingPhotos: boolean;
  photosNotReady: boolean;
  sharedFilePending?: boolean;
  /** A file from Media is still loading: a file on its way, as a shared one. */
  reuseLoading?: boolean;
}): string | null {
  if (state.sharedFilePending) return "Wait until the shared file has arrived, then press the button again.";
  if (state.reuseLoading) return LIBRARY_FILE_WAIT_MESSAGE;
  if (state.preparingFile) return "Wait until the file is ready, then press the button again.";
  if (state.preparingPhotos) return "Wait until the photos are ready, then press the button again.";
  if (state.photosNotReady) return "Wait until every photo has uploaded, or remove the ones that failed.";
  return null;
}

/**
 * The form's error line once the file from Media has loaded or failed: a line
 * about that file still coming, or (once it came) about no file, is no longer
 * true; any other line stays until the next press.
 */
export function uploadErrorAfterLibraryLoad(current: string | null, outcome: "loaded" | "failed"): string | null {
  if (current === LIBRARY_FILE_WAIT_MESSAGE) return null;
  if (outcome === "loaded" && current === CHOOSE_FILE_MESSAGE) return null;
  return current;
}

/**
 * R31 pages A1: a refused press says why at the top of the form, which can be a
 * long scroll from the button pressed (the phone's bar, or the form's own at
 * the bottom). The line is brought into view and takes focus, so it is seen
 * and read; the focus does not scroll again over the scroll already started.
 */
export function revealRefusal(
  element: { scrollIntoView(options: ScrollIntoViewOptions): void; focus(options: FocusOptions): void } | null,
  reduceMotion: boolean,
): void {
  if (!element) return;
  element.scrollIntoView({ block: "nearest", behavior: reduceMotion ? "auto" : "smooth" });
  element.focus({ preventScroll: true });
}

/**
 * R32 pages L1, R33 pages L2: a press's refusal named a field to fix, and it is
 * the phone bar's reason (the button's description) too. What is kept is that
 * a press refused, not its sentence: the line is the form's live check
 * (pressRefusalLine), so it changes or goes as soon as the form does (a
 * caption typed, Story switched to Feed, a platform unticked). "send" keeps
 * the clock at the press, which the scheduled time is judged against.
 */
export type PressRefusal = { kind: "send"; at: number } | { kind: "enhance" };

/** What the press's own checks read from the form (the short-video disclosure check is separate and frozen). */
export interface ComposerSendCheck {
  /** fileSubmitBlock for a file still on its way, or null. */
  fileBlock: string | null;
  /** Nothing typed or picked yet: a press says so by the button, not as a line. */
  untouched: boolean;
  noFile: boolean;
  caption: string;
  ownCaptionWritten: boolean;
  selectedCount: number;
  allDisabled: boolean;
  googleNeedsLocation?: boolean;
  /** A picked file, a reused item or attached photos. */
  hasMedia: boolean;
  photosNotReady: boolean;
  captionOver: boolean;
  /** Why a chosen Story cannot take this video, or null. */
  storyLengthRefusal: string | null;
  mode: PublishMode;
  scheduledFor: string;
  /** Repeat is on with fewer dates than REPEAT_MIN_COUNT. */
  repeatShort: boolean;
}

/** The clock at a press, read in the press handler (never during render). */
function pressClock(): number {
  return Date.now();
}

/** The press's checks before the disclosure check, in the press's order. */
export function composerSendRefusalBeforeDisclosure(state: ComposerSendCheck): string | null {
  if (state.fileBlock) return state.fileBlock;
  if (state.untouched) return null;
  if (state.noFile) {
    const textError = noFileSubmitError(state);
    if (textError) return textError;
  } else if (!state.hasMedia) {
    return CHOOSE_FILE_MESSAGE;
  }
  if (state.photosNotReady) return "Wait until every photo has uploaded, or remove the ones that failed.";
  if (!state.caption.trim()) return "Please enter a caption for this post.";
  // 2026-11-01 scale audit (jobs, event size): POST /api/posts 400s a caption over the
  // cap; the submit button is already disabled, this covers any other path.
  if (state.captionOver) return captionTooLongMessage("Caption");
  // Task 7: at least one target platform must stay selected.
  if (state.selectedCount === 0) {
    if (state.allDisabled && state.googleNeedsLocation) return GOOGLE_LOCATION_NEEDED_MESSAGE;
    return state.allDisabled
      ? "None of your connected platforms can publish this media. Choose a different file."
      : "Select at least one platform to publish to.";
  }
  return null;
}

/** The press's checks after the disclosure check; `at` is the clock at the press. */
export function composerSendRefusalAfterDisclosure(state: ComposerSendCheck, at: number): string | null {
  if (state.storyLengthRefusal) return state.storyLengthRefusal;
  if (state.mode === "schedule") {
    const iso = localDateTimeToUtcIso(state.scheduledFor);
    if (!iso) return "Please choose a valid date and time to schedule this post.";
    if (new Date(iso).getTime() < at + SCHEDULE_BUFFER_MS) return SCHEDULED_TIME_TOO_SOON_MESSAGE;
    if (state.repeatShort) return "Choose how many times the post repeats, then press the button again.";
  }
  return null;
}

/** Why a press would be refused now, or null. */
export function composerSendRefusal(state: ComposerSendCheck, at: number): string | null {
  if (state.untouched && !state.fileBlock) return null;
  return composerSendRefusalBeforeDisclosure(state) ?? composerSendRefusalAfterDisclosure(state, at);
}

/** A refused press's line as the form is now, or null once its check passes. */
export function pressRefusalLine(refusal: PressRefusal | null, state: ComposerSendCheck): string | null {
  if (refusal === null) return null;
  if (refusal.kind === "enhance") return state.caption.trim() ? null : "Please enter some text first to enhance.";
  return composerSendRefusal(state, refusal.at);
}

/** The press's refusal while its check still refuses; null once it passes, so a later failing edit waits for the next press. */
export function pressRefusalKept(refusal: PressRefusal | null, state: ComposerSendCheck): PressRefusal | null {
  return pressRefusalLine(refusal, state) === null ? null : refusal;
}

/** The form's error line as shown: any other line as set, else a refused press's live line. */
export function formLineShown(error: string | null, refusal: PressRefusal | null, state: ComposerSendCheck): string | null {
  return error ?? pressRefusalLine(refusal, state);
}

/**
 * R28 new-customer addendum L10: a platform's own caption makes the page a
 * text post (composerPageState), but the post is sent with its main caption
 * and the route refuses one without it, so the step is to write the Caption.
 */
export const TEXT_POST_MAIN_CAPTION_MESSAGE =
  "Write your text in the Caption box too. A post without a photo needs it, even when a platform has its own caption.";

/** Why a text post cannot be sent yet, or null. The file checks do not apply to it. */
export function noFileSubmitError(state: {
  caption: string;
  /** Some platform's own caption has text. */
  ownCaptionWritten?: boolean;
  selectedCount: number;
  allDisabled: boolean;
  googleNeedsLocation?: boolean;
}): string | null {
  if (!state.caption.trim()) return state.ownCaptionWritten ? TEXT_POST_MAIN_CAPTION_MESSAGE : TEXT_POST_EMPTY_MESSAGE;
  if (state.selectedCount === 0) {
    if (state.allDisabled && state.googleNeedsLocation) return GOOGLE_LOCATION_NEEDED_MESSAGE;
    return state.allDisabled
      ? "None of your connected platforms can publish a post without a photo or video. Add a photo or video."
      : "Select at least one platform to publish to.";
  }
  return null;
}

/** The POST /api/posts body of a text post: `textOnly` and none of the file fields. */
export interface CreateTextPostRequest extends DeferredPostFields {
  textOnly: true;
  baseCaption: string;
  platforms: Platform[];
  workspaceId: string;
  perPlatformOverrides?: Partial<Record<Platform, string>>;
  googleMetadata?: GoogleBusinessPostMetadata;
}

export function buildTextPostBody(input: {
  baseCaption: string;
  platforms: Platform[];
  deferred: DeferredPostFields;
  workspaceId: string;
  perPlatformOverrides?: Partial<Record<Platform, string>> | null;
  /** Pass only when Google Business Profile is a selected target. */
  googleMetadata?: GoogleBusinessPostMetadata;
}): CreateTextPostRequest {
  const body: CreateTextPostRequest = {
    textOnly: true,
    baseCaption: input.baseCaption,
    platforms: input.platforms,
    ...input.deferred,
    workspaceId: input.workspaceId,
  };
  // Cleaned the same way as the file bodies (lib/createPostRequest.ts).
  const overrides = cleanPlatformOverrides(input.perPlatformOverrides, input.baseCaption, input.platforms);
  if (overrides) body.perPlatformOverrides = overrides;
  if (input.googleMetadata) body.googleMetadata = input.googleMetadata;
  return body;
}

function formatBytes(bytes: number): string {
  if (bytes === 0) return "0 B";
  const k = 1024;
  const sizes = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  const value = bytes / Math.pow(k, i);
  return `${value.toFixed(1)} ${sizes[i]}`;
}

interface CreatePostFormInnerProps {
  /**
   * Roadmap Phase 7 — the posting user's footer settings (companyWebsite /
   * defaultHashtags), projected server-side (see app/posts/new/page.tsx) so
   * only these two display fields — never the full `User` row — reach this
   * client component. Optional: the live preview below still renders (minus
   * the footer) when this isn't provided.
   */
  footerSettings?: CaptionFooterUser;
  /**
   * 2026-11-01 audit — true for a member in a workspace that requires
   * approval: their publish-now is submitted for review, not published, so the
   * confirmation says so (see composerPublishConfirmCopy).
   */
  holdsForApproval?: boolean;
  /**
   * 2026-11-01 audit (M3) — the id of the workspace this page was rendered for
   * (app/posts/new/page.tsx). Sent with the create request so the server can
   * refuse when the active-workspace cookie was switched in another tab.
   * Required (final review, T9): a caller that forgets it would silently turn
   * the protection off, so the compiler rejects that instead.
   */
  workspaceId: string;
  /** 2026-11-10 — the workspace's default Google button; Google posts start from it. */
  googleButtonDefault?: GoogleButton | null;
  /** 2026-11-30 — the workspace's YouTube visibility for new posts; null or missing is Public. */
  youtubePrivacyDefault?: string | null;
  /** R11-client-journey L2: the viewer is a member; only the nothing-connected state reads it. */
  isMember?: boolean;
  /**
   * 2026-11-30: the workspace's last settled post to the short-video platform
   * was refused because its account is public (app/posts/new/page.tsx).
   */
  lastPublicPostRefused?: boolean;
  /**
   * 2026-12-01: the signed-in user's id (app/posts/new/page.tsx). An unsent
   * post is kept in this browser per workspace and per user, so another account
   * on the same browser never sees it; without it nothing is kept.
   */
  draftUserId?: string;
}

/**
 * Create with nothing connected. R11-client-journey L2: only the owner can
 * connect (a member's Settings is read-only), so a member reads who can.
 */
export function NothingConnectedState({ isMember }: { isMember: boolean }) {
  return (
    <Card className="p-6">
      {isMember ? (
        <EmptyState
          icon={<PlugZap />}
          title="No platform is connected yet"
          description="Vibe Socials publishes to the platforms connected to this workspace. The workspace owner can connect accounts for this workspace."
        />
      ) : (
        <EmptyState
          icon={<PlugZap />}
          title="Connect a platform to start posting"
          description="Vibe Socials publishes to the platforms you've connected. Connect at least one in Settings, then come back here."
          action={
            <Link href={SETTINGS_CONNECTIONS_HREF} className={buttonVariants({ variant: "primary" })}>
              Go to connections
            </Link>
          }
        />
      )}
    </Card>
  );
}

/** A video's length as the preview has read it (R71). */
type VideoLength = { kind: "waiting" } | { kind: "known"; seconds: number } | { kind: "unreadable" };

/** Far past the end of any video: the seek that makes a browser work out a missing length. */
const LENGTH_PROBE_SEEK_SEC = 1e101;

function usableVideoLength(seconds: number): boolean {
  return Number.isFinite(seconds) && seconds > 0;
}

function CreatePostFormInner({
  footerSettings,
  holdsForApproval = false,
  workspaceId,
  googleButtonDefault = null,
  youtubePrivacyDefault = null,
  isMember = false,
  lastPublicPostRefused = false,
  draftUserId,
}: CreatePostFormInnerProps) {
  const toast = useToast();
  const searchParams = useSearchParams();

  // Roadmap Phase 2 — reuse mode. `?mediaItemId=` names an already-persisted
  // MediaItem (from the media library's "Use in new post" action) to attach
  // to a new post instead of uploading a fresh file. `reuseItem` (not the
  // presence of the query param) is the source of truth for whether the
  // reuse UI renders, so a failed fetch or an explicit "use a different file"
  // cleanly falls back to the normal upload flow below.
  // R111-N: the item the address brought. Once attached it is dropped from the
  // address (the reuse effect), and that must not read as no item: the draft
  // rules below still treat it as brought by the address. A new one replaces it.
  const mediaItemIdNowInAddress = searchParams.get("mediaItemId");
  const [mediaItemIdInAddress, setMediaItemIdInAddress] = useState(mediaItemIdNowInAddress);
  if (mediaItemIdNowInAddress !== null && mediaItemIdNowInAddress !== mediaItemIdInAddress) {
    setMediaItemIdInAddress(mediaItemIdNowInAddress);
  }
  // R112-N: the same for a file shared into the app (?shared=1): dropped once
  // taken, it is still the address's doing, so the person's kept post stays
  // offered and is not saved over. Only the take itself reads the live value.
  const sharedNowInAddress = searchParams.get("shared");
  const [sharedInAddress, setSharedInAddress] = useState(sharedNowInAddress);
  if (sharedNowInAddress !== null && sharedNowInAddress !== sharedInAddress) {
    setSharedInAddress(sharedNowInAddress);
  }
  // 2026-12-01: a kept draft's Media item, on Restore, takes the same path as
  // the one in the address (Restore keeps the address's own item instead).
  const [restoredMediaItemId, setRestoredMediaItemId] = useState<string | null>(null);
  const reuseMediaItemId = restoredMediaItemId ?? mediaItemIdInAddress;
  const [reuseItem, setReuseItem] = useState<MediaItemDto | null>(null);
  const [reuseLoading, setReuseLoading] = useState(() => Boolean(mediaItemIdInAddress));
  // Review of R29 pages L6: the "loading from your library" line gets its
  // text a frame after the first render, so a screen reader hears it change
  // (a status region that mounts already filled may not be read).
  const [libraryStatusReady, setLibraryStatusReady] = useState(false);
  useEffect(() => {
    const frame = requestAnimationFrame(() => setLibraryStatusReady(true));
    return () => cancelAnimationFrame(frame);
  }, []);
  // A different caption per platform, as the user typed them, for both a fresh
  // upload and reused media (starts from the reused item's own captions). What
  // is sent and previewed is the cleaned form (lib/platformOverrides.ts).
  const [platformOverrides, setPlatformOverrides] = useState<PlatformOverrides | null>(null);

  const [uploadFile, setUploadFile] = useState<File | null>(null);
  // The caption box and the last caption the AI wrote from the media. "Remove
  // all" clears the box only while it still holds exactly that
  // (removeAllClearsCaption). R37 lead review: caption requests read the box
  // through the hook's ref, never through a render's closure.
  const captionBox = useCaptionBox();
  const { caption: uploadCaption, setCaption: setUploadCaption, lastAiCaption, forgetMediaCaption } = captionBox;
  // 2026-11-01 scale audit (jobs, event size): over the 10,000-character cap, which
  // POST /api/posts rejects - blocks the submit (lib/captionLimits.ts).
  const captionOver = captionCounter(uploadCaption).over;
  const [uploadLoading, setUploadLoading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  // R33 pages L2: that a press refused (and its clock); the line is the live check (formLineShown).
  const [pressRefusal, setPressRefusal] = useState<PressRefusal | null>(null);
  // Counts presses that got past the first checks, so a refusal with the same
  // sentence as the last one is brought into view again.
  const [pressCount, setPressCount] = useState(0);
  const uploadErrorRef = useRef<HTMLDivElement>(null);
  const [showSuccess, setShowSuccess] = useState(false);
  // Whether the post just submitted included TikTok: its processing notice
  // (TikTok guideline 5d) must still show after the form resets.
  const [submittedToTikTok, setSubmittedToTikTok] = useState(false);
  const [enhancingCaption, setEnhancingCaption] = useState(false);

  const [autoCaptionEnabled, setAutoCaptionEnabled] = useState(true);
  // R38 publishing L1: an upload outlives the render that picked the file, so
  // the automatic request reads the checkbox from here just before it goes out
  // (as Add many reads aiCaptionsRef); unticking mid-upload then sends nothing.
  const autoCaptionRef = useRef(true);
  const [autoCaptionLoading, setAutoCaptionLoading] = useState(false);
  const [captionBusy] = useState(() => captionBusyTracker(setAutoCaptionLoading));
  const connectionsRetryRef = useRef<HTMLButtonElement>(null);
  const [uploadedBlob, setUploadedBlob] = useState<UploadedBlobInfo | null>(null);
  // 07d: the description (alt text) of a single photo, uploaded or reused. With
  // several photos each one keeps its own on its AttachedPhoto.
  const [singleAltText, setSingleAltTextState] = useState("");
  // R41 L1: read live by a "Write it for me" answer (descriptionOf), as the
  // caption box's ref is, so every change of the field updates it at once.
  const singleAltTextRef = useRef("");
  const setSingleAltText = useCallback((text: string) => {
    singleAltTextRef.current = text;
    setSingleAltTextState(text);
  }, []);
  // The photo the single field is for right now (the picked File, or the reused
  // item), so a "Write it for me" answer finds its photo when it comes back.
  const singlePhotoRef = useRef<object | null>(null);

  // Roadmap Phase 5 — publish timing. `scheduledForLocal` is the raw
  // datetime-local (browser-local wall time) string; it's converted to a UTC
  // ISO `scheduledFor` only at submit. Works for both the upload and reuse flows.
  const [publishMode, setPublishMode] = useState<PublishMode>("now");
  const [scheduledForLocal, setScheduledForLocal] = useState("");
  // Earliest schedulable datetime-local value (now + buffer) for the picker's
  // `min`. A lazy useState initializer computes it once at mount, keeping the
  // impure `Date.now()` off the render path; submit-time validation is the
  // authoritative future-time check.
  const [minScheduleLocal] = useState(() =>
    toDateTimeLocalValue(new Date(Date.now() + SCHEDULE_BUFFER_MS)),
  );
  // Repeat (brief 11): Schedule mode only. Sent as `repeatAt`, the dates after
  // the first, worked out here in the viewer's zone (lib/repeatSchedule.ts).
  const [repeat, setRepeat] = useState<RepeatInterval | "none">("none");
  const [repeatCount, setRepeatCount] = useState(REPEAT_DEFAULT_COUNT);
  // Posting times and the times posts already hold, read once Schedule is
  // chosen (GET /api/posts/scheduled-times); "Next free slot" works from them.
  // R32: `refused` when the read was refused for this page's workspace (another tab switched).
  const [slotData, setSlotData] = useState<ScheduledTimes | { refused: string } | "error" | null>(null);
  // How many times "Next free slot" was pressed since the time was last typed:
  // each press moves to the free slot after the one before.
  const [slotPresses, setSlotPresses] = useState(0);
  // The mode that produced the current success banner (so it reads correctly
  // for now / schedule / draft).
  const [submittedMode, setSubmittedMode] = useState<PublishMode>("now");
  // Approval workflow — set from the create response so the success copy tells
  // the truth for a held post (nothing is queued or scheduled yet).
  const [awaitingApproval, setAwaitingApproval] = useState(false);
  // R57 publishing-flow-2 L1: how many posts a repeating schedule made, for the banner.
  const [submittedSeriesCount, setSubmittedSeriesCount] = useState<number | null>(null);
  // Final review M3 — the post was saved but its publishing never started
  // (503 DISPATCH_FAILED): the banner points at Activity to retry it, in the
  // outcome's own sentence, so it matches the toast (KK4). Null otherwise.
  const [dispatchFailed, setDispatchFailed] = useState<string | null>(null);
  // R111-N: the post this press's key had already made, as it is stored. Null otherwise.
  const [alreadyCreated, setAlreadyCreated] = useState<AlreadyCreatedView | null>(null);
  // G1 review: chosen platforms the post could not be sent to (notSentBanner).
  const [notSent, setNotSent] = useState<{ allFailed: boolean; text: string } | null>(null);
  // Task 7 — publish-now confirmation dialog. Immediate publishes can't be
  // undone once sent, so `handleUploadSubmit` opens this instead of posting
  // directly when `publishMode === "now"`; schedule/draft submit right away.
  const [confirmPublishOpen, setConfirmPublishOpen] = useState(false);
  // R39 new-customer M1, R40: the post text the confirmation was opened on.
  const [postTextAtConfirm, setPostTextAtConfirm] = useState<PostText | null>(null);
  // Posts saved on this page: the preview list is keyed on it, so the next
  // post starts on the first selected platform's tab again.
  const [postsSaved, setPostsSaved] = useState(0);
  // A file that went away by itself (FILE_LOST_MESSAGE): stays until a file is
  // attached or the person dismisses it (nextFileLostNotice).
  const [fileLost, setFileLost] = useState<FileLostNotice>("none");
  // R51: a pick refused for the file itself; its line is drawn from here, not uploadError.
  const [refusedFile, setRefusedFile] = useState<RefusedFile | null>(null);
  // R52 fix review: the failed photo's line, beside the notice (nextLostFile).
  const [lostFile, setLostFile] = useState<LostFile | null>(null);
  /** Every change to the file comes here, so the notice and the file lines follow the same events. */
  const fileEvent = (event: FileLostEvent) => {
    setFileLost((current) => nextFileLostNotice(current, event));
    setRefusedFile((current) => nextRefusedFile(current, event));
    setLostFile((current) => nextLostFile(current, event));
  };
  /** The file went away by itself: the notice and its one-press stop. */
  const loseFile = (reason: FileLostReason, file?: LostFile) => fileEvent({ type: "lost", reason, file });
  // Scrolled into view whenever the success banner appears (effect below) so
  // a submit from further down the form doesn't leave the confirmation
  // off-screen.
  const successRef = useRef<HTMLDivElement>(null);

  // Local object-URL preview for the currently attached file. Created/revoked
  // by the effect below so we never leak object URLs.
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);

  // 0-100 while a Blob upload is in flight for the active file; null when idle.
  const [uploadProgress, setUploadProgress] = useState<number | null>(null);
  // Bumped after a successful post so React remounts the (uncontrolled) file
  // input (2026-11-01 audit): clearing `uploadFile` state alone leaves the
  // browser showing the old filename, and re-choosing that same file then fires
  // no change event - so submit said "Please choose a file to upload." Same
  // technique as media-library.tsx's `fileInputKey`.
  const [fileInputKey, setFileInputKey] = useState(0);

  // Tracks the in-flight/most recent Blob upload for the CURRENT file, keyed
  // by File identity. This guarantees a given file is uploaded to Vercel
  // Blob at most once: both the attach-time auto-caption path and the
  // submit path call ensureUploaded() and share this same promise instead
  // of independently starting a second upload. Selecting a different (or
  // no) file resets this ref, which invalidates any stale in-flight upload
  // so its result is never applied to the newly selected file.
  const activeUploadRef = useRef<{
    file: File;
    promise: Promise<UploadedBlobInfo>;
    // R62 publishing-flow-2 L1: a new pick, no file, Remove all or leaving
    // the page stops its bytes.
    abort: AbortController;
  } | null>(null);
  // Counts file picks. Preparing a pick (HEIC -> JPEG, shrinking a big photo)
  // is async, so a newer pick can finish first; an older pick that finishes
  // later sees a different count and is dropped.
  const fileSelectionRef = useRef(0);

  // 07c: two or more photos in one post. Empty for a single file, which keeps
  // today's path (uploadFile / ensureUploaded) untouched. The first is the cover.
  const [photoSet, setPhotoSet] = useState<AttachedPhoto[]>([]);
  // The set as of the last change, for the async queue: it checks that a
  // photo is still attached (and still the cover) before acting on it. Every
  // change goes through changePhotoSet so the two never differ.
  const photoSetRef = useRef<AttachedPhoto[]>([]);
  // R36 lead review: the media a caption is asked about: a set's cover, else
  // the single file or the reused item. R37: by File (selectedMediaOf), so
  // "Add photos" moving the single File into the set keeps it the same media.
  const selectedMedia = () => selectedMediaOf({ single: singlePhotoRef.current, set: photoSetRef.current });
  const changePhotoSet = (change: (prev: AttachedPhoto[]) => AttachedPhoto[]) => {
    const next = change(photoSetRef.current);
    photoSetRef.current = next;
    setPhotoSet(next);
  };
  // Leaving the page stops the photo queue: no further upload starts.
  const mountedRef = useRef(false);
  // A pick of several photos is being prepared (HEIC -> JPEG, shrinking).
  const [preparingPhotos, setPreparingPhotos] = useState(false);
  // The single pick still being prepared (nextPreparingPick), or null. While it
  // is set the page counts a file, so it never sends a text post by mistake.
  const [preparingPick, setPreparingPick] = useState<number | null>(null);
  const [pickJudgment, setPickJudgment] = useState<PickJudgment>(null);
  // Switched off, the page keeps its earlier behaviour while a pick is prepared.
  const preparingFile = TEXT_POSTS_ON && preparingPick !== null;
  const [sharedSettled, setSharedSettled] = useState(false);
  // A file shared into the app (?shared=1) is a file until its take finishes
  // (sharedFileOnItsWay). Copied into a plain boolean: passing the expression
  // itself made the React compiler skip this component (lint).
  const sharedFilePending = TEXT_POSTS_ON && sharedFileOnItsWay(sharedInAddress, sharedSettled);
  const sharedPendingNow = sharedFilePending === true;
  const photoKeyRef = useRef(0);
  // Chains every set upload so the photos upload one after another, retries too.
  const photoQueueRef = useRef<Promise<void>>(Promise.resolve());

  const [tiktokMetadata, setTiktokMetadata] = useState<TikTokPostMetadata>({
    privacyLevel: "",
    disableComment: true,
    disableDuet: true,
    disableStitch: true,
  });
  const [tiktokPrivacyError, setTiktokPrivacyError] = useState<string | null>(null);
  const [tiktokCommercialEnabled, setTiktokCommercialEnabled] = useState(false);
  // TikTok guideline 1b/1c: why TikTok can't take this post (from the TikTok
  // panel), and the chosen video's length once the browser has read it.
  const [tiktokBlockingReason, setTiktokBlockingReason] = useState<string | null>(null);
  // R71: a length is known (finite and > 0), waiting (before the metadata, or
  // while the browser is asked for it) or unreadable. A screen recording
  // (MediaRecorder WebM) reports Infinity until the browser is asked; a file it
  // can't decode never gives one. Either way the post must not just wait.
  const [videoLength, setVideoLength] = useState<VideoLength>({ kind: "waiting" });
  const videoDurationSec = videoLength.kind === "known" ? videoLength.seconds : null;
  // The preview being asked for its real length. A ref, so an event that comes
  // before the next render already sees it.
  const lengthProbeRef = useRef<HTMLVideoElement | null>(null);
  // R88-P item 1b: the video's width once the metadata is read, for Instagram's width note.
  const [videoWidth, setVideoWidth] = useState<number | null>(null);
  function resetVideoLength() {
    lengthProbeRef.current = null;
    setVideoLength({ kind: "waiting" });
    setVideoWidth(null);
  }
  function readVideoMetadata(event: React.SyntheticEvent<HTMLVideoElement>) {
    const video = event.currentTarget;
    setVideoWidth(video.videoWidth > 0 ? video.videoWidth : null);
    if (usableVideoLength(video.duration)) {
      setVideoLength({ kind: "known", seconds: video.duration });
      return;
    }
    // The known fix for MediaRecorder files: a seek far past the end makes the
    // browser work the real length out (durationchange); the seek is undone
    // when it has, before anyone could have pressed play on a preview this new.
    lengthProbeRef.current = video;
    setVideoLength({ kind: "waiting" });
    try {
      video.currentTime = LENGTH_PROBE_SEEK_SEC;
    } catch {
      lengthProbeRef.current = null;
      setVideoLength({ kind: "unreadable" });
    }
  }
  function readVideoDuration(event: React.SyntheticEvent<HTMLVideoElement>) {
    const video = event.currentTarget;
    // A length that isn't usable yet changes nothing: before the metadata it is
    // still waiting, and during the seek the seek's end decides.
    if (!usableVideoLength(video.duration)) return;
    setVideoLength({ kind: "known", seconds: video.duration });
    if (lengthProbeRef.current === video) {
      lengthProbeRef.current = null;
      video.currentTime = 0;
    }
  }
  // The bound on the probe: once its seek has finished (seeked, or the
  // timeupdate a seek fires), a length still not usable is unreadable.
  function finishLengthProbe(event: React.SyntheticEvent<HTMLVideoElement>) {
    const video = event.currentTarget;
    if (lengthProbeRef.current !== video) return;
    lengthProbeRef.current = null;
    setVideoLength(
      usableVideoLength(video.duration) ? { kind: "known", seconds: video.duration } : { kind: "unreadable" },
    );
    video.currentTime = 0;
  }
  // Only while the length is still unread (before the metadata, or during the
  // probe). An error during playback after it was read leaves the length true.
  function readVideoError() {
    lengthProbeRef.current = null;
    setVideoLength((current) => (current.kind === "known" ? current : { kind: "unreadable" }));
  }
  // V1: the video's cover, kept with the video it was chosen for, so another
  // file (or a sent post) is back to the platform default without a reset.
  const [coverState, setCoverState] = useState<{ videoUrl: string; choice: CoverChoice } | null>(null);

  // 2026-11-30 — starts on the workspace's choice in Settings, Public when unset.
  const initialYoutubePrivacy = youtubePrivacyFromWorkspace(youtubePrivacyDefault);
  // R85: not made for kids unless the creator says so.
  const [youtubeMetadata, setYoutubeMetadata] = useState<YouTubePostMetadata>({
    privacyStatus: initialYoutubePrivacy,
    madeForKids: false,
  });
  // 2026-11-10 — a Google photo post's type and button, from the workspace default.
  const initialGoogleMetadata = (): GoogleBusinessPostMetadata =>
    googleButtonDefault ? { postType: "update", button: googleButtonDefault } : { postType: "update" };
  const [googleMetadata, setGoogleMetadata] = useState<GoogleBusinessPostMetadata>(initialGoogleMetadata);
  // R68 pages-b L1: what a type switch keeps lives here, not in the box, which
  // leaves the page while a new file prepares. The success reset forgets it.
  const initialGoogleMemory = (): GoogleTypeMemory => ({ fields: {}, button: initialGoogleMetadata().button });
  const [googleMemory, setGoogleMemory] = useState<GoogleTypeMemory>(initialGoogleMemory);
  // The Google box starts collapsed behind its summary (M1); Offer, Event or a
  // press with a required field missing opens it (composer/google-post-box.tsx).
  const [googleBoxOpen, setGoogleBoxOpen] = useState(false);
  // 2026-11-10 — Feed or Story, for Instagram and for Facebook separately. Feed is preselected.
  const [instagramPlacement, setInstagramPlacement] = useState<PlacementChoice>(() => initialPlacements().instagram);
  const [facebookPlacement, setFacebookPlacement] = useState<PlacementChoice>(() => initialPlacements().facebook);

  // Roadmap Phase 7 / Task 6 — single source of truth for connection state:
  // the same read-only `GET /api/connections` the dashboard's
  // connection-health widget calls (via this shared hook). `loading` feeds
  // deriveComposerGate below, which distinguishes "still loading" from
  // "loaded and empty" and from "failed"; TikTok/YouTube no longer run their
  // own ad-hoc fetches to determine connectedness.
  const {
    connections,
    loading: connectionsLoading,
    error: connectionsError,
    reload: reloadConnections,
  } = useConnections(workspaceId);

  // Roadmap Phase 7 — platforms to show a live preview card for: connected
  // platforms only, in the app's standard display order.
  const connectedPlatforms = useMemo(
    () =>
      PLATFORM_ORDER.filter((platform) =>
        connections?.some((c) => c.platform === platform && c.connected),
      ),
    [connections],
  );

  // Task 7 — per-post platform targeting. `deselected` tracks platforms the
  // user has explicitly opted OUT of for this post; `selectedPlatforms`
  // derives the chosen subset from it. Starting `deselected` empty means
  // everything defaults to selected, including a platform whose connection
  // finishes loading after mount (it simply appears in `connectedPlatforms`
  // later and, having never been deselected, is selected).
  const [deselected, setDeselected] = useState<Set<Platform>>(new Set());

  // Drives the TikTok/YouTube settings gate below and the per-platform media
  // compatibility, for BOTH the upload and reuse flows: originally gated on
  // `uploadFile` alone (a real File only exists in the upload flow), so reuse
  // mode needs the equivalent signal from `reuseItem` instead. `null` until
  // some media is chosen.
  const activeMimeType = photoSet[0]?.file.type ?? uploadFile?.type ?? reuseItem?.mimeType ?? null;

  // 2026-11-01 audit: a platform whose client can't publish the chosen media
  // (YouTube/TikTok are video-only, Facebook Page images-only) is shown
  // disabled with a reason and left out of `selectedPlatforms`, so it is never
  // sent, previewed or given settings. Derived from `deselected` + the media -
  // not written into state - so picking different media restores the user's own
  // choices. See lib/postTargets.ts / PLATFORM_ACCEPTED_MEDIA.
  // Posts without a photo (2026-11-10): with nothing attached only the platforms
  // that take text alone can be chosen; attaching a file restores the rest.
  // composerPageState, with the switch read at load (TEXT_POSTS_ON); what it
  // means for the page comes from composerPageView.
  const pageState = composerPageState({
    preparingFile,
    sharedFilePending,
    reuseLoading,
    hasReuseItem: reuseItem !== null,
    hasUploadFile: uploadFile !== null,
    photoCount: photoSet.length,
    caption: uploadCaption,
    overrides: platformOverrides,
    connected: connectedPlatforms,
    deselected,
  }, TEXT_POSTS_ON);
  // Set by the first press of the submit button (platformListAlert).
  const [triedSend, setTriedSend] = useState(false);
  // Every photo is judged for each platform, not the first alone (R21 M1).
  // Joined into a key so the list only changes when a type or the order does.
  const photoSetTypeKey = photoSetTypeKeyOf(photoSet);
  const photoSetTypes = useMemo(() => (photoSetTypeKey ? photoSetTypeKey.split(" ") : []), [photoSetTypeKey]);
  // A text value, so upload progress on the photos does not redo the view.
  // 2026-11-10 — Feed or Story (lib/storyPlacement.ts). A second photo turns a
  // chosen Story back to Feed; it is adjusted while rendering, so no render, and
  // no request, ever has a Story with several photos (the server refuses those).
  const attachedFileCount = photoSet.length > 0 ? photoSet.length : uploadFile || reuseItem ? 1 : 0;
  const instagramChoice = reconcilePlacement(instagramPlacement, attachedFileCount);
  if (instagramChoice !== instagramPlacement) setInstagramPlacement(instagramChoice);
  const facebookChoice = reconcilePlacement(facebookPlacement, attachedFileCount);
  if (facebookChoice !== facebookPlacement) setFacebookPlacement(facebookChoice);
  const judgedType = judgedMimeType(photoSet, activeMimeType ?? pickJudgment?.mimeType ?? null);
  // R73-C: the single file's size for the size rule (a fresh pick, or a Media
  // item by its stored size, so both get the same answer); unknown while a pick prepares.
  const judgedSizeBytes = photoSet.length > 0 ? null : (uploadFile?.size ?? reuseItem?.sizeBytes ?? null);
  const instagramStoryChosen = hasStoryPart(instagramChoice.placement);
  // R88-P: a Story only sends no Reel, so the Reel's length rule does not apply.
  const instagramStoryOnly = instagramChoice.placement === "story";
  // R88-P: the single video's length, once read, for the platforms' length rules.
  const judgedDurationSec = photoSet.length === 0 && judgedType?.startsWith("video/") ? videoDurationSec : null;
  const pinterestTestMode = connections?.some((c) => c.platform === "pinterest" && c.testMode === true) ?? false;
  const googleNeedsLocation = connections?.some((c) => c.needsLocation === true) ?? false;
  const pageView = useMemo(
    () =>
      composerPageView({
        pageState,
        connected: connectedPlatforms,
        deselected,
        mimeType: judgedType,
        mimeTypes: photoSetTypes,
        sizeBytes: judgedSizeBytes,
        durationSec: judgedDurationSec,
        sizeContext: { instagramStory: instagramStoryChosen, instagramStoryOnly, pinterestTestMode },
        googleNeedsLocation,
        mode: publishMode,
        loading: uploadLoading,
        triedSend,
      }),
    [
      pageState,
      connectedPlatforms,
      deselected,
      judgedType,
      photoSetTypes,
      judgedSizeBytes,
      judgedDurationSec,
      instagramStoryChosen,
      instagramStoryOnly,
      pinterestTestMode,
      googleNeedsLocation,
      publishMode,
      uploadLoading,
      triedSend,
    ],
  );
  const {
    noFile,
    untouched,
    choices: platformChoices,
    selected: selectedPlatforms,
    platformAlert,
    textNotice,
    instagramStoryTooLarge,
  } = pageView;
  // Set by a press on the untouched page; it goes once there is a file or text.
  const [untouchedPressed, setUntouchedPressed] = useState(false);
  if (untouchedPressed && !untouched) setUntouchedPressed(false);
  const untouchedMessage = untouchedSubmitMessage({
    untouched,
    pressed: untouchedPressed,
    connected: connectedPlatforms,
  });
  // Only while the page is in text mode: with a file again it has nothing to say.
  const fileLostShown = noFile && fileLostNoticeShown(fileLost);
  const tiktokSelected = selectedPlatforms.includes("tiktok");
  const waitingForVideoLength = activeMimeType?.startsWith("video/") && videoLength.kind === "waiting";
  const videoLengthUnreadable = Boolean(activeMimeType?.startsWith("video/")) && videoLength.kind === "unreadable";
  // Why Publish is blocked for TikTok right now, or null (lib/tiktokPostRules.ts).
  const tiktokBlock = tiktokPublishBlock({
    tiktokSelected,
    blockingReason: tiktokBlockingReason ?? (waitingForVideoLength
      ? VIDEO_LENGTH_WAITING_TEXT
      : null),
    videoLengthUnreadable,
    commercialContentEnabled: tiktokCommercialEnabled,
    metadata: tiktokMetadata,
  });
  const youtubeSelected = selectedPlatforms.includes("youtube");
  // Google's options apply to a photo post only; a video goes to the gallery.
  // A text post is always a post, so its options apply too.
  const googleOptionsShown =
    selectedPlatforms.includes("google_business_profile") &&
    (noFile || Boolean(activeMimeType?.startsWith("image/")));
  // A Story needs a file: with none, a Story chosen earlier is not sent (it
  // comes back when a file is attached again). Q1: Feed and Story follows
  // every Story rule, but its feed post still publishes the caption.
  const placements = composerPlacements({
    noFile,
    selected: selectedPlatforms,
    instagram: instagramChoice.placement,
    facebook: facebookChoice.placement,
  });
  const instagramStory = placements.storyRules.includes("instagram");
  const facebookStory = placements.storyRules.includes("facebook_page");
  const activeVideoDurationSec = activeMimeType?.startsWith("video/") ? videoDurationSec : null;
  // Why a chosen Story cannot take this video, or null.
  const storyLengthRefusal =
    (instagramStory ? storyVideoLengthRefusal("instagram", activeVideoDurationSec) : null) ??
    (facebookStory ? storyVideoLengthRefusal("facebook_page", activeVideoDurationSec) : null);
  // Shown under the caption box while every selected platform is a Story.
  const captionStoryNote = storyOnlyCaptionNote(selectedPlatforms, placements.storyOnly);
  // R88-P: notes that block nothing. Instagram's width (item 1b), YouTube's
  // title and hashtag count (items 8, 10) and a phone number in a Google post (item 9).
  const instagramWidthNote = selectedPlatforms.includes("instagram") && activeMimeType?.startsWith("video/")
    ? instagramVideoWidthNote(videoWidth)
    : null;
  const youtubeCaption = { caption: uploadCaption, override: platformOverrides?.youtube ?? null, user: footerSettings };
  const youtubeTitle = youtubeTitleLine(youtubeCaption);
  const youtubeTagsNote = youtubeHashtagNote(youtubeCaption);
  const googlePhone = googleOptionsShown
    ? googlePhoneNote({
        caption: uploadCaption,
        override: platformOverrides?.google_business_profile ?? null,
        user: footerSettings,
      })
    : null;
  // A Story repeated for weeks is rarely meant, so Repeat is off for one.
  const storyChosen = instagramStory || facebookStory;
  const repeatOn = publishMode === "schedule" && repeat !== "none" && !storyChosen;
  const repeatDates = repeatOn
    ? repeatSchedule(new Date(scheduledForLocal), repeat as RepeatInterval, repeatCount)
    : [];
  // R64 pages-b L1: performSubmit builds the request from the form as it was at
  // the press, after the upload, and the success clears it, so an edit made while
  // a Schedule or Save draft sends would be dropped unseen. Those fields lock
  // until the send ends, and so does every other control that shapes the post
  // (R64 fix review L1; the frozen platform settings named in the brief stay as they are).
  // The file stays changeable, which stops the send (R63).
  // Publish now's dialog covers the form while it sends. R65 review L1: each part
  // takes it as its own disabled prop; nothing is wrapped around a part.
  const sendLocksFields = uploadLoading && !confirmPublishOpen;
  // 2026-11-30: a close, reload or link away asks first while the post holds
  // anything not yet sent. R72: while it is being sent, a close or reload still
  // asks (the upload would stop); an in-app link doesn't (the send carries on).
  // A send resets the form, which takes the guard down.
  useLeaveWarning(
    createLeaveLevel({
      hasFile: uploadFile !== null || photoSet.length > 0 || reuseItem !== null || preparingPick !== null,
      caption: uploadCaption,
      overrides: platformOverrides,
      sending: uploadLoading,
    }),
    CREATE_LEAVE_MESSAGE,
  );
  // 2026-11-30: said up front while that platform is ticked; it blocks nothing.
  const publicRefusalLine = publicAccountRefusalLine(selectedPlatforms, lastPublicPostRefused);
  // V1: the video the Cover control is for, and the source its frame is captured from.
  const coverVideo: { url: string; source: File | string } | null =
    reuseItem && reuseItem.mimeType.startsWith("video/")
      ? { url: reuseItem.storageLocation, source: reuseItem.storageLocation }
      : !reuseItem && photoSet.length === 0 && uploadFile?.type.startsWith("video/") && previewUrl
        ? { url: previewUrl, source: uploadFile }
        : null;
  const coverChoice: CoverChoice =
    coverVideo && coverState?.videoUrl === coverVideo.url ? coverState.choice : { kind: "default" };
  const coverPicker = coverVideo ? (
    <VideoCoverPicker
      key={coverVideo.url}
      videoUrl={coverVideo.url}
      durationSec={videoDurationSec}
      value={coverChoice}
      onChange={(choice) => setCoverState({ videoUrl: coverVideo.url, choice })}
      disabled={sendLocksFields}
    />
  ) : null;
  // Sent only for a selected platform with Story or Feed and Story chosen: a
  // feed post's request stays as it was.
  const storyRequestFields = placements.requestFields;
  // What the preview shows: what would really change the post (selected, not
  // blank, not the main caption). The request builders clean the same way.
  const previewOverrides = cleanPlatformOverrides(
    platformOverrides,
    uploadCaption,
    selectedPlatforms,
  );

  // 2026-12-01: Back can't be guarded in the app router, and a crash or a tab
  // closed after "Leave" loses the post too, so the unsent post is kept in this
  // browser (lib/createDraft.ts) and offered back when Create opens.
  const draftKey = draftUserId ? createDraftKey(workspaceId, draftUserId) : null;
  // R72 RA-2: opened with a Media item or a shared file, the kept draft is
  // offered too; Restore brings back its text and keeps what the address brought.
  const draftFromAddress = Boolean(mediaItemIdInAddress) || Boolean(sharedInAddress);
  // R111-N: the post's key (lib/createDraft.ts newCreateClientKey). The same for
  // every try of this draft and kept with it, so a send repeated after a lost
  // answer or a reload is answered with the post the server already made.
  const [clientKey, setClientKey] = useState(newCreateClientKey);
  const [draftOffer, setDraftOffer] = useState<{ draft: CreateDraft; text: string } | null>(null);
  // Set once the kept draft can no longer be lost unseen: there was none, it was
  // restored or discarded, or new work set it aside. Until then nothing is saved,
  // so a draft not yet offered in this visit is never overwritten.
  const [draftSettled, setDraftSettled] = useState(false);
  // After Restore of a post with a picked file: the file can only come back by
  // choosing it again, and stays kept by name until then.
  const [draftFileAgain, setDraftFileAgain] = useState<{
    media: Extract<DraftMedia, { kind: "file" }>;
    captionBack: boolean;
    /** R73-C B7: the line was dismissed; the kept draft still names the file. */
    dismissed?: boolean;
  } | null>(null);
  const draftSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // R72 RA-5: the save waiting out its 500 ms, run at once when the page goes away.
  const draftPendingSaveRef = useRef<(() => void) | null>(null);
  // R72 RA-7: the savedAt of the draft this tab last wrote or restored. Only
  // that one is removed, so a draft another tab kept since survives a send here.
  const draftWrittenAtRef = useRef<number | null>(null);
  // The single pick being prepared (HEIC to JPEG, shrinking): uploadFile is set
  // only once it is ready, so until then the draft keeps this pick by name.
  const [preparingPickFile, setPreparingPickFile] = useState<{ selection: number; name: string; type: string } | null>(null);
  // R72 RA-3b: each prepared file and the name and type it was picked under, so
  // a HEIC photo is asked for again by the name the person knows. R73-C B6: the
  // photos of a set too, so its first photo is, whichever one comes first.
  const [pickedAs, setPickedAs] = useState<ReadonlyMap<File, { name: string; type: string }>>(() => new Map());
  useEffect(() => {
    if (!draftKey) return;
    const frame = requestAnimationFrame(() => {
      const now = Date.now();
      const storage = browserDraftStorage();
      // R72 RA-4: drafts of other workspaces and accounts expire too.
      sweepCreateDrafts(storage, now);
      const draft = readCreateDraft(storage, draftKey, now);
      if (draft) setDraftOffer({ draft, text: draftOfferText(draft, new Date()) });
      else setDraftSettled(true);
    });
    return () => cancelAnimationFrame(frame);
  }, [draftKey]);
  const firstPickedFile = photoSet[0]?.file ?? uploadFile;
  const pickPreparing = preparingPick !== null;
  const draftPreparingFile =
    pickPreparing && preparingPickFile?.selection === preparingPick ? preparingPickFile : null;
  const draftPickedFile = (firstPickedFile && pickedAs.get(firstPickedFile)) || firstPickedFile;
  const draftMedia: DraftMedia | null = reuseItem
    ? { kind: "library", id: reuseItem.id }
    : reuseLoading && reuseMediaItemId
      ? { kind: "library", id: reuseMediaItemId }
      : draftPreparingFile
        ? { kind: "file", name: draftPreparingFile.name, type: draftPreparingFile.type }
        : draftPickedFile
          ? { kind: "file", name: draftPickedFile.name, type: draftPickedFile.type }
          : (draftFileAgain?.media ?? null);
  const draftState = {
    caption: uploadCaption,
    // R72 RA-6: every connected platform's own caption, selectable now or not:
    // after Restore of a file draft the platforms needing the file are greyed
    // out until it is chosen again, and their captions must outlive that.
    overrides: cleanPlatformOverrides(platformOverrides, uploadCaption, connectedPlatforms, placements.storyOnly),
    deselected: [...deselected],
    media: draftMedia,
    savedAt: 0,
    clientKey,
  };
  const draftNow = draftToKeep({ ...draftState, sending: uploadLoading });
  // R111-N fix round 2: a different post gets a new key. The form went back to
  // empty, or its media was removed or changed: a post an earlier, unanswered
  // send made must not swallow it. Edits of the same post, a retry and a
  // Restore (media arriving where there was none) keep the key.
  const keyPost = {
    media: draftMedia ? JSON.stringify(draftMedia) : null,
    hasWork: draftToKeep({ ...draftState, sending: false }) !== null,
  };
  const [keyPostSeen, setKeyPostSeen] = useState(keyPost);
  if (keyPost.media !== keyPostSeen.media || keyPost.hasWork !== keyPostSeen.hasWork) {
    const otherPost =
      (keyPostSeen.media !== null && keyPost.media !== keyPostSeen.media) || (keyPostSeen.hasWork && !keyPost.hasWork);
    setKeyPostSeen(keyPost);
    if (otherPost) setClientKey(newCreateClientKey());
  }
  // What the person did here sets the offer aside, and the new work is kept
  // instead. Opened from the address, the item, its own captions, the shared
  // file and the caption written for it are not their doing: only typing is.
  const ownCaptions = reuseItem
    ? captionsAfterReuseDismissed(reuseItem, uploadCaption, platformOverrides)
    : { caption: uploadCaption, overrides: platformOverrides };
  const draftOwnWork = draftFromAddress
    ? draftToKeep({
        caption: ownCaptions.caption === lastAiCaption ? "" : ownCaptions.caption,
        overrides: cleanPlatformOverrides(ownCaptions.overrides, uploadCaption, connectedPlatforms),
        deselected: [],
        media: null,
        sending: false,
        savedAt: 0,
      }) !== null
    : draftNow !== null;
  if (draftOffer && draftOwnWork) {
    setDraftOffer(null);
    setDraftSettled(true);
  }
  // A file attached ends the request to choose the kept one again.
  if (draftFileAgain && (firstPickedFile || reuseItem || reuseLoading || preparingPick !== null)) setDraftFileAgain(null);
  // One text value, so a render that changes nothing kept never restarts the wait.
  const draftJson = draftNow ? JSON.stringify(draftNow) : null;
  // Set once this visit has had work to keep. Work emptied after that (text
  // deleted, a restored item that no longer loads) takes the kept draft with it,
  // so deleted text is never offered back; opening Create empty never does, and
  // nothing is removed while a send is under way (a failed one keeps the post).
  const draftHadWorkRef = useRef(false);
  useEffect(() => {
    draftPendingSaveRef.current = null;
    if (!draftKey || !draftSettled) return;
    if (draftJson === null && (!draftHadWorkRef.current || uploadLoading || pickPreparing)) return;
    if (draftJson !== null) draftHadWorkRef.current = true;
    const save = () => {
      draftSaveTimerRef.current = null;
      draftPendingSaveRef.current = null;
      const storage = browserDraftStorage();
      if (draftJson === null) {
        clearCreateDraftIfSavedAt(storage, draftKey, draftWrittenAtRef.current);
        draftWrittenAtRef.current = null;
      } else {
        const savedAt = Date.now();
        saveCreateDraft(storage, draftKey, { ...(JSON.parse(draftJson) as CreateDraft), savedAt });
        draftWrittenAtRef.current = savedAt;
      }
    };
    const timer = setTimeout(save, 500);
    draftSaveTimerRef.current = timer;
    draftPendingSaveRef.current = () => {
      clearTimeout(timer);
      save();
    };
    return () => {
      // Not the pending save: the next run replaces it, and leaving runs it.
      clearTimeout(timer);
      if (draftSaveTimerRef.current === timer) draftSaveTimerRef.current = null;
    };
  }, [draftKey, draftSettled, draftJson, uploadLoading, pickPreparing]);
  // R72 RA-5: the last half second of typing is saved when the page goes away.
  useEffect(() => {
    const saveNow = () => draftPendingSaveRef.current?.();
    window.addEventListener("pagehide", saveNow);
    return () => {
      window.removeEventListener("pagehide", saveNow);
      saveNow();
    };
  }, []);
  function restoreDraft(draft: CreateDraft) {
    setDraftOffer(null);
    setDraftSettled(true);
    draftWrittenAtRef.current = draft.savedAt;
    const overrides = Object.fromEntries(
      Object.entries(draft.overrides ?? {}).filter(([platform]) => connectedPlatforms.includes(platform as Platform)),
    ) as PlatformOverrides;
    const hasOverrides = Object.keys(overrides).length > 0;
    // Opened from the address, the item's own captions stay where the draft kept none.
    if (!draftFromAddress || draft.caption !== "") setUploadCaption(draft.caption);
    if (!draftFromAddress || hasOverrides) setPlatformOverrides(hasOverrides ? overrides : null);
    // R72 RA-1: the person's own unticks, for the platforms still connected.
    setDeselected(new Set(draft.deselected.filter((platform) => connectedPlatforms.includes(platform))));
    // The item or the shared file the address brought stays attached. That is a
    // new post with the kept text, so it keeps this form's own key.
    if (draftFromAddress) return;
    // R111-N: the kept post whole, so its own key: a send that landed before a
    // reload is then answered with that post, not made again.
    if (draft.clientKey) setClientKey(draft.clientKey);
    if (draft.media?.kind === "library") {
      setReuseLoading(true);
      setRestoredMediaItemId(draft.media.id);
    } else if (draft.media?.kind === "file") {
      setDraftFileAgain({ media: draft.media, captionBack: draft.caption.trim() !== "" || hasOverrides });
    }
  }
  function discardDraft() {
    setDraftOffer(null);
    setDraftSettled(true);
    setClientKey(newCreateClientKey());
    draftWrittenAtRef.current = null;
    if (draftKey) clearCreateDraft(browserDraftStorage(), draftKey);
  }
  /** A sent post is no longer unsent: what was kept for it goes (the form resets in the same step). */
  function forgetDraft() {
    if (draftSaveTimerRef.current) clearTimeout(draftSaveTimerRef.current);
    draftSaveTimerRef.current = null;
    // Sent: the save that was waiting is not run when the page goes away.
    draftPendingSaveRef.current = null;
    // The form's reset after the send is not work emptied: it must not schedule a
    // second removal, which could take a draft another tab kept meanwhile.
    draftHadWorkRef.current = false;
    setDraftFileAgain(null);
    // R73-C B5: the post just sent, as this press's render held it. A kept draft
    // of the same caption and media goes, whichever tab or time kept it, and so
    // does its offer: a sent post is never offered as unsent.
    const sent = { caption: uploadCaption, media: draftMedia };
    if (draftKey) {
      const storage = browserDraftStorage();
      clearCreateDraftIfSavedAt(storage, draftKey, draftWrittenAtRef.current);
      clearCreateDraftIfSent(storage, draftKey, sent);
    }
    if (draftOffer && draftMatchesSent(draftOffer.draft, sent)) {
      setDraftOffer(null);
      setDraftSettled(true);
    }
    draftWrittenAtRef.current = null;
  }

  // Roadmap Phase 2 — load the reuse target, if any. Runs once per distinct
  // `reuseMediaItemId` (a fresh navigation from the media library always
  // remounts this component, so the realistic case of the param changing
  // while already mounted doesn't arise). Mirrors the MediaLibrary
  // fetch-effect convention: state starts pre-set via the `useState`
  // initializer above so nothing is set synchronously in the effect body
  // itself — every setState here happens after the `await`.
  useEffect(() => {
    if (!reuseMediaItemId) return;

    let cancelled = false;

    (async () => {
      // R111-N: the address's item only while the live address still names it:
      // Back can restore this page as it was rendered with ?mediaItemId=.
      if (!restoredMediaItemId && !addressHas("mediaItemId")) {
        setReuseLoading(false);
        return;
      }
      try {
        // R32: the workspace this page was drawn for; a refusal's sentence is toasted below.
        const response = await fetch(withWorkspaceId(`/api/media/${encodeURIComponent(reuseMediaItemId)}`, workspaceId));
        const data = (await response.json().catch(() => null)) as
          | { item?: MediaItemDto; error?: string }
          | null;

        if (cancelled) return;

        if (!response.ok || !data?.item) {
          toast.error(
            data?.error ?? "Couldn't load that media item. Upload a new file instead.",
          );
          loseFile("library-failed");
          setUploadError((current) => uploadErrorAfterLibraryLoad(current, "failed"));
          setReuseLoading(false);
          return;
        }

        const item = data.item;
        setReuseItem(item);
        resetVideoLength();
        fileEvent({ type: "attached" });
        setSingleAltText("");
        singlePhotoRef.current = item;
        // R30 new-customer L1: what was typed while the item loaded stays.
        setUploadCaption((current) => captionsAfterReuseLoaded(item, current, null).caption);
        setPlatformOverrides((current) => captionsAfterReuseLoaded(item, "", current).overrides);
        // R31 publishing L7: a press while it loaded may have left a line about the file.
        setUploadError((current) => uploadErrorAfterLibraryLoad(current, "loaded"));
        // R111-N: attached, ?mediaItemId= leaves the address (as ?shared= does),
        // so Back, a reload or a restored tab after the send don't bring the
        // post back filled and looking unsent.
        dropAddressParam("mediaItemId");
        // R37 pages L1: no automatic caption here. The item can arrive before
        // "Generate a caption when media is added" is on screen, or while Create
        // shows only "Connect a platform"; Caption from media captions it.
        setReuseLoading(false);
      } catch {
        if (cancelled) return;
        toast.error("Couldn't load that media item. Upload a new file instead.");
        loseFile("library-failed");
        setUploadError((current) => uploadErrorAfterLibraryLoad(current, "failed"));
        setReuseLoading(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [reuseMediaItemId, restoredMediaItemId, setSingleAltText, setUploadCaption, toast, workspaceId]);

  // Build (and clean up) an object URL for the attached file so we can render
  // an inline media preview without touching the upload flow.
  // With several photos it is the cover's (the platform previews show it).
  const previewFile = photoSet[0]?.file ?? uploadFile;
  useEffect(() => {
    if (!previewFile) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- syncs derived preview state with the attached file; pre-existing pattern newly flagged by react-hooks 7.1 (required by eslint-config-next 16.4)
      setPreviewUrl(null);
      return;
    }
    const objectUrl = URL.createObjectURL(previewFile);
    setPreviewUrl(objectUrl);
    return () => URL.revokeObjectURL(objectUrl);
  }, [previewFile]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Clear the inline TikTok privacy validation once a level is chosen.
  useEffect(() => {
    if (tiktokMetadata.privacyLevel) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- clears validation once a level is chosen; pre-existing pattern newly flagged by react-hooks 7.1 (required by eslint-config-next 16.4)
      setTiktokPrivacyError(null);
    }
  }, [tiktokMetadata.privacyLevel]);

  // Scroll the success banner into view on submit — the form can be tall
  // enough that a submit from near the bottom leaves the confirmation
  // off-screen otherwise. Respects the user's reduced-motion preference.
  useEffect(() => {
    if (!showSuccess) return;
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    successRef.current?.scrollIntoView({ block: "nearest", behavior: reduce ? "auto" : "smooth" });
  }, [showSuccess]);

  // R31 pages A1: a press the form refused brings its line into view
  // (revealRefusal). The line is on the page only when the press set one.
  useEffect(() => {
    if (pressCount === 0) return;
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    revealRefusal(uploadErrorRef.current, reduce);
  }, [pressCount]);

  // Roadmap Phase 2 — leave reuse mode and fall back to the normal upload
  // flow. The `?mediaItemId` query param already left the address once the
  // item was attached; clearing `reuseItem` is what drives the UI back to
  // the file input.
  // R29 publishing L3: only captions still the item's own are cleared, and
  // (R37) an unedited AI caption, by the media-changed rule.
  function handleDismissReuse() {
    const kept = reuseItem
      ? captionsAfterReuseDismissed(reuseItem, uploadCaption, platformOverrides)
      : { caption: uploadCaption, overrides: platformOverrides };
    setReuseItem(null);
    setSingleAltText("");
    singlePhotoRef.current = null;
    // A caption still being written for the item is dropped (its isStale), so
    // its busy state ends here; no other pick can be under way in reuse mode.
    captionBusy.stop();
    setPlatformOverrides(kept.overrides);
    setUploadCaption(kept.caption);
    forgetMediaCaption();
  }

  // Uploads `file` to Vercel Blob at most once. Concurrent/subsequent calls
  // for the SAME file (by reference) reuse the in-flight or already-resolved
  // upload instead of starting a new one, so the attach-time auto-caption
  // path and the submit path never double-upload. If the upload fails, the
  // cache entry is cleared so a later retry with the same file can try
  // again.
  function ensureUploaded(file: File): Promise<UploadedBlobInfo> {
    if (activeUploadRef.current && activeUploadRef.current.file === file) {
      return activeUploadRef.current.promise;
    }

    const uploadKey = generateBlobKey(file);
    const abort = new AbortController();

    setUploadProgress(0);

    // Set once this upload has settled. A final progress event can be delivered
    // AFTER the promise resolves; without this it re-showed "Uploading... 100%"
    // right after the bar had been cleared (2026-11-01 audit).
    let settled = false;

    const promise = upload(uploadKey, file, {
      access: "public",
      handleUploadUrl: uploadRouteUrl(workspaceId),
      clientPayload: uploadSizePayload(file),
      abortSignal: abort.signal,
      // Progress feedback only; does not change upload semantics. Guarded so a
      // stale in-flight upload for a swapped-out file never moves the bar.
      onUploadProgress: (event) => {
        if (!settled && activeUploadRef.current?.file === file) {
          setUploadProgress(event.percentage);
        }
      },
    }).then(
      (newBlob) => {
        settled = true;
        const blobInfo: UploadedBlobInfo = {
          url: newBlob.url,
          filename: file.name,
          mimeType: file.type,
          sizeBytes: file.size,
        };

        // Only commit to state if this upload is still the active one for
        // the currently selected file (the user may have swapped files
        // while this upload was in flight).
        if (activeUploadRef.current?.file === file) {
          setUploadedBlob(blobInfo);
          setUploadProgress(null);
        }

        return blobInfo;
      },
      async (err: unknown) => {
        settled = true;
        if (activeUploadRef.current?.file === file) {
          activeUploadRef.current = null;
          setUploadProgress(null);
        }
        // Stopped on purpose: nothing to say about it.
        // Only this file aborts it, always with a SingleUploadStopReason as the reason.
        if (abort.signal.aborted) throw new SingleUploadAbortedError(abort.signal.reason as SingleUploadStopReason);
        // A full workspace storage reaches the user as its own sentence, not
        // as the blob client's generic token failure (lib/uploadFailure.ts).
        throw await explainUploadFailure(err, workspaceId);
      },
    );

    activeUploadRef.current = { file, promise, abort };

    return promise;
  }

  async function runAutoCaptionFromMedia(options: {
    overwrite: boolean;
    blobOverride?: UploadedBlobInfo;
    /** The picked file, for grabbing a video's frames locally (no cross-origin canvas). */
    fileOverride?: File | null;
    /** True once the file this caption is for has been replaced by a newer pick. */
    isStale?: () => boolean;
    /**
     * R39 publishing L1: the automatic caption, not a press. It reads
     * "Generate a caption when media is added" again right before the request,
     * after the frame grab, so unticking meanwhile sends nothing.
     */
    automatic?: boolean;
  }) {
    const blob = options.blobOverride ?? uploadedBlob;
    // What the answer must still match when it comes back (captionResultApplies):
    // the media, and the box as it is now (the hook's ref, not this closure).
    const press = captionBox.pressed(selectedMedia());

    if (!blob) {
      setUploadError(
        "Please upload a media file first before generating a caption.",
      );
      return;
    }

    const busy = captionBusy.start();
    // Lead review: let go at once by a media change, and by an untick when
    // automatic; aborted after AI_REQUEST_TIMEOUT_MS (useCaptionBox). R40: and
    // once the box changes so its answer can't be written; an automatic one
    // with text in the box already is never taken, and sends nothing.
    const request = captionBox.aiRequestStarted({
      media: true,
      automatic: options.automatic === true,
      intoCaption: { press, overwrite: options.overwrite },
    });
    try {
      if (!request.live()) return;
      setUploadError(null);

      // For a video, a few still frames let the AI see what it shows
      // (lib/videoFrames.ts). Grabbing them never throws: [] means the
      // caption is written without them.
      const frames = blob.mimeType.startsWith("video/")
        ? await extractVideoFrames(options.fileOverride ?? uploadFile ?? blob.url)
        : [];
      // Nothing is sent for media that is gone, or once the switch is off.
      const mediaThere = request.live() && !options.isStale?.();
      if (options.automatic ? !automaticRequestMayGo(autoCaptionRef, mediaThere) : !mediaThere) return;

      // No answer, or one that is not JSON, reads as a sentence that the
      // caption is unchanged (lib/captionRequest.ts), never "Failed to fetch".
      const result = await requestCaption(
        "/api/posts/auto-caption",
        {
          workspaceId,
          blobUrl: blob.url,
          mimeType: blob.mimeType,
          ...(frames.length > 0 ? { frames } : {}),
          // R96-L: the caption's language when the business has no captions yet.
          language: browserLanguage(),
        },
        "caption",
        undefined,
        request.signal,
      );

      // Let go, dismissed or replaced meanwhile: the answer is not for this post.
      if (!request.live() || options.isStale?.() || selectedMedia() !== press.askedAbout) {
        return;
      }

      if (!result.ok) {
        console.error("Error generating caption from media:", result.error);
        // R43 new-customer L4, R44 L2: no one pressed anything for the caption
        // written when a file is added, so a refusal says what didn't happen,
        // as Add many does. R44 review L1: a lost answer is not one; the AI may
        // have written a caption that never arrived, so its sentence stays.
        toast.error(
          options.automatic && result.error !== CAPTION_OFFLINE_MESSAGE
            ? automaticCaptionRefusedText(result.error)
            : result.error,
        );
        return;
      }
      const caption = result.caption;

      // Written, and remembered as the AI's, only when it applies.
      captionBox.answered(press, { caption, selectedNow: selectedMedia(), overwrite: options.overwrite });
    } catch (err: unknown) {
      console.error("Error generating caption from media:", err);
      if (request.live() && !options.isStale?.() && selectedMedia() === press.askedAbout) {
        // R44 lead review: an unexpected throw fails the automatic request too.
        toast.error(options.automatic ? automaticCaptionRefusedText(CAPTION_FAILED_MESSAGE) : CAPTION_FAILED_MESSAGE);
      }
    } finally {
      // A newer press or pick keeps the busy state it took.
      captionBusy.end(busy);
      request.done();
    }
  }

  // R63 new-customer L1: a dropped upload's stop is worded by what the page
  // holds once the change settles, so it is told here, not when it is dropped.
  const droppedStopRef = useRef<((stop: SingleUploadStop) => void) | null>(null);
  function settleDroppedUpload(stop: "changed" | "removed") {
    droppedStopRef.current?.(stop);
    droppedStopRef.current = null;
  }

  // The one way a file gets attached: picked in the file input, or shared to
  // the installed app on Android (the effect below). Null clears the pick;
  // `photosFollow`: the photos attachPickedPhotos is about to attach replace it.
  async function attachPickedFile(pickedFile: File | null, options: { photosFollow?: boolean } = {}) {
    const selection = ++fileSelectionRef.current;
    setPreparingPick((current) =>
      nextPreparingPick(current, pickedFile ? { type: "pick", selection } : { type: "clear" }),
    );
    setPreparingPickFile(pickedFile ? { selection, name: pickedFile.name, type: pickedFile.type } : null);
    setPickJudgment((current) =>
      nextPickJudgment(current, pickedFile ? { type: "pick", selection, file: pickedFile } : { type: "clear" }),
    );
    // Clearing the pick is the person's own doing (or the form's reset): no
    // "file went away" notice is left over from before. A pick that then fails
    // sets it again below.
    if (!pickedFile) fileEvent({ type: "reset" });
    // A new pick (or none) replaces any attached photos too, and the caption
    // the AI wrote for them (Remove all and the last photo removed come here).
    forgetMediaCaption();
    changePhotoSet((prev) => (prev.length === 0 ? prev : []));
    setUploadFile(null);
    resetVideoLength();
    setUploadedBlob(null);
    // A description belongs to its photo: a new pick starts without one.
    setSingleAltText("");
    singlePhotoRef.current = null;
    setShowSuccess(false);
    // Changing (or clearing) the file invalidates any
    // in-flight/completed upload for the previous file so it
    // can never be applied to this new selection, and stops its bytes.
    // R63 pages-b L1: the set's uploads too, so new photos never wait behind them.
    const dropped = activeUploadRef.current;
    activeUploadRef.current = null;
    abortPhotoUploads();
    if (dropped) {
      // R63 new-customer L2: its error handler no longer sees it as active.
      setUploadProgress(null);
      const earlier = droppedStopRef.current;
      dropped.abort.abort(
        new Promise<SingleUploadStop>((resolve) => {
          droppedStopRef.current = (stop) => {
            earlier?.(stop);
            resolve(stop);
          };
        }),
      );
    }
    if (!pickedFile && !options.photosFollow) settleDroppedUpload("removed");

    if (!pickedFile) {
      // A cleared input ends any busy state an earlier pick or press left.
      captionBusy.stop();
      return;
    }

    const busy = captionBusy.start();
    try {
      setUploadError(null);

      // iPhone HEIC -> JPEG, big photos shrunk, unsupported
      // types refused with a clear message (prepareUploadFile.ts).
      let nextFile: File;
      try {
        nextFile = await prepareUploadFile(pickedFile);
      } catch (prepareError) {
        // R64 pages-b L3: the page was left: nothing to show, as the success path below.
        if (!mountedRef.current) return;
        setPreparingPick((current) => nextPreparingPick(current, { type: "settled", selection }));
        setPickJudgment((current) => nextPickJudgment(current, { type: "settled", selection }));
        if (selection === fileSelectionRef.current) {
          // Refused: nothing is attached.
          settleDroppedUpload("removed");
          // Clear the input so the same file can be picked again.
          setFileInputKey((key) => key + 1);
          // R50 pages-b L1, R51: a refusal of the file itself (over 512 MB,
          // empty) holds on every try, so its own sentence stays and nothing
          // says "Add it again". Any other failure may pass next time.
          if (prepareError instanceof PrepareFileError && prepareError.kind === "file") {
            fileEvent({ type: "refused", file: { name: pickedFile.name, message: prepareError.message } });
          } else {
            loseFile("prepare-failed");
          }
        }
        throw prepareError;
      }
      setPreparingPick((current) => nextPreparingPick(current, { type: "settled", selection }));
      setPickJudgment((current) => nextPickJudgment(current, { type: "settled", selection }));
      // A newer pick replaced it, or the page was left: nothing is attached or uploaded.
      if (selection !== fileSelectionRef.current || !mountedRef.current) {
        return;
      }
      setUploadFile(nextFile);
      setPickedAs(new Map([[nextFile, { name: pickedFile.name, type: pickedFile.type }]]));
      settleDroppedUpload("changed");
      fileEvent({ type: "attached" });
      singlePhotoRef.current = nextFile;

      const blobInfo = await ensureUploaded(nextFile);
      // A newer pick replaced this one while it uploaded: its
      // caption must not land on the newer photo. R65 publishing-flow L3: nor
      // is it asked for once the page is left, as the photo-set path does.
      const isStale = () => selection !== fileSelectionRef.current || !mountedRef.current;
      if (isStale()) {
        return;
      }

      if (autoCaptionRef.current) {
        await runAutoCaptionFromMedia({
          overwrite: false,
          blobOverride: blobInfo,
          fileOverride: nextFile,
          isStale,
          automatic: true,
        });
      }
    } catch (err: unknown) {
      // R64 pages-b L3: the toasts are app-wide, so a page that was left says nothing.
      if (err instanceof SingleUploadAbortedError || !mountedRef.current) return;
      console.error(
        "Error uploading media for auto-caption:",
        err,
      );
      // A newer pick has replaced this one: its error is moot.
      if (selection === fileSelectionRef.current) {
        toast.error(
          (err as Error).message ||
            "Failed to prepare media for posting. Please try again.",
        );
      }
    } finally {
      // Only the latest pick or press owns the busy state.
      captionBusy.end(busy);
    }
  }

  // V1: the cover's image, uploaded like a photo: the chosen file, or the
  // chosen frame captured in the browser. Null when it could not be had.
  async function uploadCoverImage(
    choice: CoverChoice,
    source: File | string,
  ): Promise<{ image: UploadedCoverImage | null; error: string | null }> {
    try {
      const file =
        choice.kind === "upload"
          ? choice.file
          : choice.kind === "frame"
            ? await captureVideoFrame(source, choice.timeMs)
            : null;
      if (!file) return { image: null, error: null };
      // Under this workspace's covers/ folder: the posts route takes no other.
      const blob = await upload(coverBlobPathname(workspaceId), file, {
        access: "public",
        handleUploadUrl: uploadRouteUrl(workspaceId),
        clientPayload: uploadSizePayload(file),
      });
      return { image: { url: blob.url, mimeType: file.type, sizeBytes: file.size }, error: null };
    } catch (err: unknown) {
      // R21 publishing-flow L1: why it failed (signed out, storage full), as a photo's upload says.
      return { image: null, error: await coverUploadFailedText(err, workspaceId) };
    }
  }

  // 07c: one photo of a set, uploaded the way ensureUploaded uploads a single
  // file (same key, route and storage-full sentence) but without its
  // one-file state, which the single path keeps for itself.
  async function uploadPhoto(
    file: File,
    onProgress: (percent: number) => void,
    signal: AbortSignal,
  ): Promise<UploadedBlobInfo> {
    let settled = false;
    try {
      const newBlob = await upload(generateBlobKey(file), file, {
        access: "public",
        handleUploadUrl: uploadRouteUrl(workspaceId),
        clientPayload: uploadSizePayload(file),
        abortSignal: signal,
        onUploadProgress: (event) => {
          if (!settled) onProgress(event.percentage);
        },
      });
      return { url: newBlob.url, filename: file.name, mimeType: file.type, sizeBytes: file.size };
    } catch (err: unknown) {
      // Removed while it uploaded: no sentence to find for it.
      if (signal.aborted) throw err;
      throw await explainUploadFailure(err, workspaceId);
    } finally {
      settled = true;
    }
  }

  // R40 publishing L3: "Write it for me" writes into the post, so it holds the
  // submit like a caption request (useCaptionBox): until done, let go by a
  // form reset or (lead review) its own photo going (null: nothing is written
  // or said), or out of time (its lost-answer sentence). `photo` is what
  // whereDescriptionGoes follows: the File, or the reused item.
  //
  // R41 L1: the answer is written only while the photo's description reads as
  // it did at the press; typing in it lets the request go (the effect below).
  async function writePhotoDescription(blob: UploadedBlobInfo, photo: object): Promise<string | null> {
    const descriptionAtPress = descriptionOf(photo) ?? "";
    const request = captionBox.aiRequestStarted({ media: false, automatic: false, photo, descriptionAtPress });
    try {
      const text = await requestPhotoDescription(blob, workspaceId, undefined, request.signal);
      return request.live() && descriptionOf(photo) === descriptionAtPress ? text : null;
    } catch (err: unknown) {
      if (!request.live()) return null;
      throw err;
    } finally {
      request.done();
    }
  }

  // 07d: "Write it for me" for the single photo. The answer goes to that photo
  // wherever it is now: still the single photo (returned, for the field), moved
  // into the set by "Add photos" (written onto its place there), or gone (dropped).
  async function describeSinglePhoto(blob: UploadedBlobInfo, photo: object): Promise<string | null> {
    const text = await writePhotoDescription(blob, photo);
    if (text === null) return null;
    const target = whereDescriptionGoes(photo, { single: singlePhotoRef.current, set: photoSetRef.current });
    if (target?.to === "set") {
      changePhotoSet((prev) => patchPhoto(prev, target.key, { altText: text }));
      return null;
    }
    return target?.to === "single" ? text : null;
  }

  // A photo's description as it reads now, wherever the photo is; null once it is gone.
  function descriptionOf(photo: object): string | null {
    const target = whereDescriptionGoes(photo, { single: singlePhotoRef.current, set: photoSetRef.current });
    if (target?.to === "set") return photoSetRef.current.find((entry) => entry.key === target.key)?.altText ?? "";
    return target?.to === "single" ? singleAltTextRef.current : null;
  }

  // R40 lead review: a photo's "Write it for me" stops holding the submit, and
  // its fetch is aborted, once that photo is gone (removed, replaced, the set
  // cleared, the form reset); the other photos' descriptions keep waiting.
  // R41 L1: and once its description no longer reads as at the press.
  const { letGoAiRequests } = captionBox;
  const letGoDescriptions = useEffectEvent(() => {
    letGoAiRequests((kind) => {
      if (kind.photo === undefined) return false;
      const now = descriptionOf(kind.photo);
      return now === null || now !== (kind.descriptionAtPress ?? now);
    });
  });
  useEffect(() => {
    letGoDescriptions();
  }, [photoSet, uploadFile, reuseItem, singleAltText]);

  const isPhotoAttached = (key: string) => photoSetRef.current.some((photo) => photo.key === key);
  // R62 fix review M1: the file a pressed send is waiting on; leaving the page
  // lets that upload finish so the post still goes out.
  const submitUploadRef = useRef<File | null>(null);
  // R62 publishing-flow-2 L1: the photo uploading now, so Remove, Remove all
  // and leaving the page stop its bytes.
  const photoUploadAbortsRef = useRef(new Map<string, AbortController>());
  function abortPhotoUploads() {
    for (const abort of photoUploadAbortsRef.current.values()) abort.abort();
    photoUploadAbortsRef.current.clear();
  }
  useEffect(() => {
    const aborts = photoUploadAbortsRef.current;
    const single = activeUploadRef;
    const sending = submitUploadRef;
    const dropped = droppedStopRef;
    return () => {
      for (const abort of aborts.values()) abort.abort();
      aborts.clear();
      // R62 fix review M1: a pressed send waiting on this upload still goes out.
      if (single.current && single.current.file !== sending.current) single.current.abort.abort("left");
      // A send whose file was dropped, its replacement not settled yet, ends quietly.
      dropped.current?.("left");
      dropped.current = null;
    };
  }, []);
  const isCoverPhoto = (key: string) => photoSetRef.current[0]?.key === key;

  // Queue photos for upload behind any already uploading. With `wantCaption`
  // (a fresh pick), the AI caption is written once, from the first of them to
  // finish while it is the cover, and dropped if it stops being the cover.
  function queuePhotoUploads(
    entries: { key: string; file: File }[],
    isStale: () => boolean,
    wantCaption: boolean,
  ) {
    // The checkbox is read in onCaption, when the request would go out; the
    // spinner the pick started ends either way (onCaption or onDone).
    const writeCaption = wantCaption;
    photoQueueRef.current = photoQueueRef.current.then(() =>
      uploadPhotosInOrder(entries, {
        upload: uploadPhoto,
        aborts: photoUploadAbortsRef.current,
        isStale,
        isAttached: isPhotoAttached,
        isCover: isCoverPhoto,
        onUpdate: (key, patch) => changePhotoSet((prev) => patchPhoto(prev, key, patch)),
        onCaption: writeCaption
          ? (key, blob, file) => {
              // Unticked while the set uploaded: nothing is sent.
              if (!autoCaptionRef.current) {
                if (!isStale()) setAutoCaptionLoading(false);
                return;
              }
              void runAutoCaptionFromMedia({
                overwrite: false,
                blobOverride: blob,
                fileOverride: file,
                isStale: () => isStale() || !isCoverPhoto(key),
                automatic: true,
              }).finally(() => {
                if (!isStale()) setAutoCaptionLoading(false);
              });
            }
          : undefined,
        onDone: (captionStarted) => {
          if (writeCaption && !captionStarted) setAutoCaptionLoading(false);
        },
      }),
    );
  }

  // 07c: several photos picked at once in the main input (`replace`: it
  // replaces what is attached; only shown with fewer than two photos) or
  // added with "Add photos". A pick that breaks a rule attaches nothing and
  // says why (lib/postMedia.ts).
  async function attachPickedPhotos(picked: File[], replace: boolean) {
    const attachedCount = replace ? 0 : Math.max(photoSetRef.current.length, 1);
    // An iPhone photo counts as the JPEG it becomes; checked again after.
    const problem = photoPickProblem(
      attachedCount,
      picked.map((file) => ({ type: preparedTypeOf(file), name: file.name })),
    );
    if (problem) {
      setUploadError(problem);
      if (replace) setFileInputKey((key) => key + 1);
      return;
    }

    if (replace) {
      void attachPickedFile(null, { photosFollow: true });
      setUploadProgress(null);
    }
    const selection = fileSelectionRef.current;
    const isStale = () => selection !== fileSelectionRef.current || !mountedRef.current;
    const nextKey = () => `photo-${++photoKeyRef.current}`;
    // Adding to a single attached photo: it moves into the set, first.
    const first: AttachedPhoto[] =
      !replace && photoSetRef.current.length === 0 && uploadFile && uploadedBlob
        ? [
            {
              key: nextKey(),
              file: uploadFile,
              status: "uploaded",
              progress: 0,
              blob: uploadedBlob,
              error: null,
              // Its description goes with it into the set.
              altText: singleAltText,
            },
          ]
        : [];
    if (first.length > 0) {
      setUploadFile(null);
      setUploadedBlob(null);
      setSingleAltText("");
      singlePhotoRef.current = null;
    }
    // Shown at once, marked "Preparing", while HEIC photos convert.
    const placeholders: AttachedPhoto[] = picked.map((file) => ({
      key: nextKey(),
      file,
      status: "preparing",
      progress: 0,
      blob: null,
      error: null,
    }));
    const pickKeys = new Set(placeholders.map((photo) => photo.key));
    changePhotoSet((prev) => addPhotos(prev.length > 0 ? prev : first, placeholders));
    setUploadError(null);
    setShowSuccess(false);
    setPreparingPhotos(true);
    if (replace && autoCaptionRef.current) setAutoCaptionLoading(true);

    // The photo being prepared (preparePhotos asks isAttached first), so a failed one's line can name it.
    let preparingName: string | null = null;
    try {
      const prepared = await preparePhotos(placeholders, {
        prepare: (file) => preparePickedPhoto(file),
        isStale,
        isAttached: (key) => {
          preparingName = placeholders.find((photo) => photo.key === key)?.file.name ?? null;
          return isPhotoAttached(key);
        },
      });
      if (!prepared) return;
      // Every photo prepared: a later refusal is the pick's, not one photo's.
      preparingName = null;

      const typeProblem = photoPickProblem(attachedCount, prepared.map((entry) => entry.file));
      if (typeProblem) throw new Error(typeProblem);

      for (const { key, file } of prepared) {
        changePhotoSet((prev) => patchPhoto(prev, key, { file, status: "waiting" }));
      }
      // Each photo's picked name, for the kept draft (R73-C B6).
      const pickedNames = prepared.flatMap(({ key, file }) => {
        const pickedFile = placeholders.find((photo) => photo.key === key)?.file;
        return pickedFile ? [[file, { name: pickedFile.name, type: pickedFile.type }] as const] : [];
      });
      setPickedAs((prev) => new Map([...(replace ? [] : prev), ...pickedNames]));
      fileEvent({ type: "attached" });
      if (replace) settleDroppedUpload("changed");
      queuePhotoUploads(prepared, isStale, replace);
    } catch (err: unknown) {
      if (isStale()) return;
      if (replace) settleDroppedUpload("removed");
      // Attach nothing from this pick.
      changePhotoSet((prev) => prev.filter((photo) => !pickKeys.has(photo.key)));
      const message = (err as Error).message || "Failed to prepare media for posting. Please try again.";
      // Nothing stays attached: the line goes with the notice, so a press or
      // Improve caption can't wipe it. Beside photos that stay, it is the form's line.
      if (photosFailureLosesFile({ attachedBefore: attachedCount })) {
        const named: string | null = preparingName;
        loseFile("photos-failed", { name: named && !message.includes(named) ? named : null, message });
      } else {
        setUploadError(message);
      }
      if (replace) {
        setFileInputKey((key) => key + 1);
        setAutoCaptionLoading(false);
      }
    } finally {
      setPreparingPhotos(false);
    }
  }

  // Back to an empty picker: the last photo removed, or "Remove all".
  function clearAttachedPhotos() {
    void attachPickedFile(null);
    setFileInputKey((k) => k + 1);
  }

  // "Remove all": a caption the AI wrote for these photos, still unedited,
  // goes with them (attachPickedFile's forgetMediaCaption) so the next photos
  // get their own; the question says so. Per-platform captions stay.
  const removeAllClearsTheCaption = removeAllClearsCaption(uploadCaption, lastAiCaption);
  function removeAllPhotos() {
    abortPhotoUploads();
    setUploadError(null);
    clearAttachedPhotos();
  }

  function removeAttachedPhoto(key: string) {
    photoUploadAbortsRef.current.get(key)?.abort();
    const current = photoSetRef.current;
    if (current.length === 1 && current[0].key === key) {
      // The caption the AI wrote for it goes too, as "Remove all" does
      // (attachPickedFile): it would otherwise go out as a text post.
      clearAttachedPhotos();
      return;
    }
    // The set's caption is asked about its first photo: removing that lets it go.
    if (current[0]?.key === key) captionBox.letGoAiRequests((kind) => kind.media);
    changePhotoSet((prev) => removePhoto(prev, key));
  }

  // R40 review: a move that puts another photo first changes the media the
  // set's caption is asked about, so a caption request lets go at once, as
  // removing the cover does. Descriptions are about their own photo and stay.
  function moveAttachedPhoto(key: string, direction: -1 | 1) {
    const coverBefore = photoSetRef.current[0]?.key;
    changePhotoSet((prev) => movePhoto(prev, key, direction));
    if (photoSetRef.current[0]?.key !== coverBefore) captionBox.letGoAiRequests((kind) => kind.media);
  }

  function retryAttachedPhoto(key: string) {
    const photo = photoSetRef.current.find((p) => p.key === key);
    if (!photo || photo.status !== "failed") return;
    const selection = fileSelectionRef.current;
    changePhotoSet((prev) => patchPhoto(prev, key, { status: "waiting", error: null }));
    queuePhotoUploads(
      [{ key, file: photo.file }],
      () => selection !== fileSelectionRef.current || !mountedRef.current,
      false,
    );
  }

  // What to render while connections load, resolve, or fail — pure rule in
  // lib/composerGate.ts. Computed here, above the shared-file effect that
  // waits for it; the early returns that use it are further down.
  const composerGate = deriveComposerGate(connections, connectionsLoading);

  // Android share target: public/sw.js parked the shared file in Cache Storage
  // and sent the user here with ?shared=1. It is taken only once the form
  // shows (lib/sharedFile.ts shouldTakeSharedFile), for the same reason the
  // file input waits for it (see the gate comment near the early returns).
  // The ref makes it one take per mount even if the gate changes mid-take.
  // Not cancelled on unmount on purpose: the take empties the cache, so a
  // dropped result would lose the file (React's dev double-mount would do
  // exactly that).
  // R54 client-journey: a share that brought no file (none stored, or stale)
  // is a file the person meant to attach that didn't arrive: the lost-file
  // notice and its stop, so a caption alone doesn't silently post as text.
  // R55 new-customer L2: the notice is far below the form; on a phone the
  // person saw an empty Media field and no word, so a toast says it at once.
  const attachSharedFile = useEffectEvent((file: File | null) => {
    if (file) {
      void attachPickedFile(file);
      return;
    }
    toast.error(SHARE_LOST_TOAST);
    loseFile("share-failed");
  });
  const sharedParam = searchParams.get("shared");
  const sharedTakenRef = useRef(false);
  useEffect(() => {
    if (!shouldTakeSharedFile(sharedParam, composerGate) || sharedTakenRef.current) return;
    sharedTakenRef.current = true;
    void (async () => {
      const file = await takeSharedFile();
      // Arrived (now a pick being prepared, in the same render) or found nothing.
      setSharedSettled(true);
      attachSharedFile(file);
      // Removed whether a file came or not, so a reload doesn't repeat the notice.
      dropAddressParam("shared");
    })();
  }, [sharedParam, composerGate]);

  useEffect(() => {
    if (publishMode !== "schedule" || slotData !== null) return;
    let cancelled = false;
    // R32 new-customer L3: the times of the workspace this page was drawn for only.
    void readScheduledTimes(workspaceId).then((read) => {
      if (!cancelled) setSlotData(read);
    });
    return () => {
      cancelled = true;
    };
  }, [publishMode, slotData, workspaceId]);

  function fillNextFreeSlot() {
    if (!slotData || slotData === "error" || "refused" in slotData) return;
    const presses = slotPresses + 1;
    const next = nextFreeSlots(slotData.slots, slotData.taken, new Date(), presses)[presses - 1];
    if (!next) {
      toast.error("No free posting time was found. Pick a date and time by hand.");
      return;
    }
    setScheduledForLocal(toDateTimeLocalValue(next));
    setSlotPresses(presses);
  }

  // R40 publishing L3: the post's text as it would be sent now, for the send
  // and for the confirmation's check (postTextChangedSince).
  function postTextNow(): PostText {
    const descriptions = reuseItem
      ? reuseItem.mimeType.startsWith("image/")
        ? [singleAltText]
        : []
      : photoSet.length > 0
        ? photoSet.map((photo) => photo.altText)
        : uploadFile?.type.startsWith("image/")
          ? [singleAltText]
          : [];
    return { caption: uploadCaption, overrides: platformOverrides, descriptions };
  }

  // Extracted from handleUploadSubmit below (Task 7 / Step 5) so it can run
  // either directly (schedule/draft — no confirmation needed) or via the
  // publish-now confirmation dialog's onConfirm (immediate publish). Every
  // blocking validation (file/caption/platforms/schedule/tiktok privacy)
  // already ran in handleUploadSubmit before either path reaches here, so
  // this only builds the request and submits it. Handles its own
  // loading/toast/error state and never throws — ConfirmDialog always closes
  // after this resolves; failures surface via toast, same as before this task.
  async function performSubmit() {
    setUploadLoading(true);

    // Deferred (schedule/draft) jobs persist tiktok/youtube metadata on the
    // job (PostJob.publishMetadata) and replay it at publish — see
    // server/jobs/posting.ts. The schedule time was already validated in
    // handleUploadSubmit before it called (or deferred calling) this
    // function, so re-deriving it here from the same unchanged state is safe.
    const deferred: DeferredPostFields = {};
    if (publishMode === "draft") {
      deferred.draft = true;
    } else if (publishMode === "schedule") {
      const iso = localDateTimeToUtcIso(scheduledForLocal);
      if (iso) {
        deferred.scheduledFor = iso;
      }
    }

    const photoDescriptions = postTextNow().descriptions;

    try {
      let postData: CreatePostRequest | CreatePostReuseRequest | CreatePostMediaRequest | CreateTextPostRequest;

      if (noFile) {
        // A post without a photo: no upload, no file fields.
        postData = buildTextPostBody({
          baseCaption: uploadCaption,
          platforms: selectedPlatforms,
          deferred,
          workspaceId,
          perPlatformOverrides: platformOverrides,
          googleMetadata: googleOptionsShown ? googleMetadata : undefined,
        });
      } else if (reuseItem) {
        // Roadmap Phase 2 — reuse: no upload, attach the existing MediaItem.
        postData = buildReusePostBody({
          mediaItemId: reuseItem.id,
          baseCaption: uploadCaption,
          // Task 7 — chosen platform subset for this post.
          platforms: selectedPlatforms,
          deferred,
          workspaceId,
          // Cleaned by the builder, the same way as for the preview.
          perPlatformOverrides: platformOverrides,
          storyOnly: placements.storyOnly,
          // Task 7 — only attach metadata for a platform still selected for
          // this post; a deselected TikTok/YouTube isn't published to.
          tiktokMetadata: tiktokSelected ? tiktokMetadata : undefined,
          youtubeMetadata: youtubeSelected ? youtubeMetadata : undefined,
          googleMetadata: googleOptionsShown ? googleMetadata : undefined,
        });
      } else if (photoSet.length > 0) {
        // 07c: the attached photos in the order shown (handleUploadSubmit
        // checked every one is uploaded). One left gives today's body.
        postData = buildPhotosPostBody({
          blobs: photoSet.flatMap((photo) => (photo.blob ? [photo.blob] : [])),
          baseCaption: uploadCaption,
          platforms: selectedPlatforms,
          deferred,
          workspaceId,
          perPlatformOverrides: platformOverrides,
          storyOnly: placements.storyOnly,
          tiktokMetadata: tiktokSelected ? tiktokMetadata : undefined,
          youtubeMetadata: youtubeSelected ? youtubeMetadata : undefined,
          googleMetadata: googleOptionsShown ? googleMetadata : undefined,
        });
      } else {
        // Unreachable given the guard in handleUploadSubmit (this branch only
        // runs when reuseItem is falsy, and that guard already required
        // reuseItem || uploadFile), but narrows `uploadFile` to `File` for
        // TypeScript without a non-null assertion.
        if (!uploadFile) {
          setUploadError("Please choose a file to upload.");
          setUploadLoading(false);
          return;
        }

        // Reuses the attach-time upload when it already covers this exact
        // file; only uploads if it hasn't been (or needs to be re-) uploaded.
        submitUploadRef.current = uploadFile;
        let blob: UploadedBlobInfo;
        try {
          blob = await ensureUploaded(uploadFile);
        } finally {
          if (submitUploadRef.current === uploadFile) submitUploadRef.current = null;
        }

        postData = buildUploadPostBody({
          blob,
          baseCaption: uploadCaption,
          // Task 7 — chosen platform subset for this post.
          platforms: selectedPlatforms,
          deferred,
          workspaceId,
          // Cleaned by the builder, the same way as for the preview.
          perPlatformOverrides: platformOverrides,
          storyOnly: placements.storyOnly,
          // Task 7 — only attach metadata for a platform still selected for
          // this post; a deselected TikTok/YouTube isn't published to.
          tiktokMetadata: tiktokSelected ? tiktokMetadata : undefined,
          youtubeMetadata: youtubeSelected ? youtubeMetadata : undefined,
          googleMetadata: googleOptionsShown ? googleMetadata : undefined,
        });
      }

      // 07d: each photo's description beside its file; a video takes none. On
      // a reused photo an empty field sends none, so it keeps the one it has.
      postData = withPhotoDescriptions(postData, photoDescriptions);

      // Repeat: the dates after the first; the first is `scheduledFor`.
      const repeatFields =
        repeatOn && repeatDates.length >= REPEAT_MIN_COUNT
          ? { repeatAt: repeatDates.slice(1).map((date) => date.toISOString()) }
          : {};

      // V1: a frame whose image could not be had still goes as its time
      // (Instagram uses it); an uploaded cover that failed stops here.
      let coverFields: ReturnType<typeof coverRequestFields> = {};
      if (coverVideo && coverChoice.kind !== "default") {
        const { image, error: coverError } = await uploadCoverImage(coverChoice, coverVideo.source);
        if (coverChoice.kind === "upload" && !image) {
          toast.error(coverError ?? "The cover image could not be uploaded. Try again, or choose Platform default.");
          setUploadLoading(false);
          return;
        }
        coverFields = coverRequestFields(coverChoice, image);
      }

      // A rejected fetch throws PostConnectionLostError (lib/postSubmitFailure.ts).
      // R111-N: the draft's key; the server makes one post per key.
      const response = await sendPostRequest(
        JSON.stringify({ ...postData, ...storyRequestFields, ...repeatFields, ...coverFields, clientKey }),
      );

      const data: unknown = await response.json().catch(() => null);
      const existingPost = response.ok ? alreadyCreatedView(data) : null;

      // Response → what the composer does (lib/composerSubmitOutcome.ts).
      const outcome = composerSubmitOutcome({ ok: response.ok, body: data, mode: publishMode });
      // A series says how many posts it made ("4 posts scheduled.").
      const seriesMessage =
        "repeatAt" in repeatFields && outcome.kind === "success"
          ? (data as { message?: unknown } | null)?.message
          : null;

      // Nothing was created: keep the form so the user can fix and resend.
      if (!outcome.resetForm) {
        // A refused series keeps the server's sentence: the limits count UTC
        // days, so it names the full day in UTC. R82-T: a daily limit's refusal
        // adds what that UTC day covers in this browser's time, from the time
        // sent (a series' refused one is the answer's `date`).
        const seriesDate = (data as { date?: unknown } | null)?.date;
        const sentAt = typeof seriesDate === "string" ? seriesDate : deferred.scheduledFor;
        toast.error(withUtcDaySpan(outcome.toast, data, sentAt));
        // 2026-11-01 audit (M3): the workspace was switched in another tab, so
        // pressing Post again can only 409 again until the page is reloaded.
        // A toast fades; pin the server's message in the form's error banner.
        // The form itself is left exactly as it is (file, caption, platforms).
        if (outcome.kind === "workspace_changed") {
          setUploadError(outcome.toast);
        }
        setUploadLoading(false);
        return;
      }

      // The post exists — created, or (DISPATCH_FAILED, final review M3) saved
      // but its publishing never started, so it sits `failed` in Activity (or,
      // when the route couldn't mark it, shows as publishing until the stuck-job
      // reconciler fails it; KK4). Either way the form resets: pressing Post
      // again would create a second job, and retrying the first later would
      // publish it twice.
      const postNotSent = outcome.kind === "success" ? (outcome.notSent ?? null) : null;
      // R111-N: an existing post says what it is, not what this press would have made.
      if (existingPost) {
        if (existingPost.problem) toast.error(existingPost.text);
        else toast.success(existingPost.text);
      } else if (outcome.kind === "dispatch_failed" || postNotSent?.allFailed) {
        toast.error(outcome.toast);
      } else {
        toast.success(typeof seriesMessage === "string" && seriesMessage ? seriesMessage : outcome.toast);
      }
      setAlreadyCreated(existingPost);
      // The next post is a new one.
      setClientKey(newCreateClientKey());
      // R113: and nothing in the form came from the address any more, so a
      // Restore after this send brings back the kept post's own media.
      setMediaItemIdInAddress(null);
      setSharedInAddress(null);
      setNotSent(postNotSent);
      setDispatchFailed(outcome.kind === "dispatch_failed" ? outcome.toast : null);
      setAwaitingApproval(outcome.kind === "success" && outcome.heldForApproval);
      const seriesCount =
        "repeatAt" in repeatFields && outcome.kind === "success"
          ? (data as { series?: { count?: unknown } } | null)?.series?.count
          : null;
      setSubmittedSeriesCount(typeof seriesCount === "number" ? seriesCount : null);
      setSubmittedMode(publishMode);
      setSubmittedToTikTok(tiktokSelected);
      setShowSuccess(true);
      setPostsSaved((count) => count + 1);
      forgetDraft();
      // R38 new-customer M1: answers pressed for this post (Improve, Adapt)
      // must not land in the next one.
      captionBox.formReset();
      setUploadCaption("");
      // A new post has not been tried yet (platformListAlert).
      setTriedSend(false);
      // Nor has it lost a file: an old notice must not show on the next post.
      fileEvent({ type: "reset" });
      // Detach the media once the post is saved. For the reuse path this
      // prevents an accidental second submit from re-posting the same item;
      // for the upload path it clears the file state as before. Clearing
      // `reuseItem` returns the composer to the normal file-upload UI.
      setUploadFile(null);
      setUploadedBlob(null);
      setSingleAltText("");
      singlePhotoRef.current = null;
      changePhotoSet(() => []);
      // R64 pages-b L2: the attachment ends as a cleared pick ends it (attachPickedFile(null)).
      // A file picked while the post saved is now stale, its upload and any photo
      // uploads stop, and no caption is written for it into the next post.
      ++fileSelectionRef.current;
      setPreparingPick((current) => nextPreparingPick(current, { type: "clear" }));
      setPickJudgment((current) => nextPickJudgment(current, { type: "clear" }));
      const leftOver = activeUploadRef.current;
      activeUploadRef.current = null;
      abortPhotoUploads();
      // The upload this post was sent with has finished; only another is stopped.
      if (leftOver && leftOver.file !== uploadFile) leftOver.abort.abort("removed");
      settleDroppedUpload("removed");
      captionBusy.stop();
      // Clear the finished upload's bar and remount the file input, so the old
      // filename is gone and choosing the same file again fires a change event.
      setUploadProgress(null);
      setFileInputKey((key) => key + 1);
      setReuseItem(null);
      setPlatformOverrides(null);
      setPublishMode("now");
      setScheduledForLocal("");
      setRepeat("none");
      setRepeatCount(REPEAT_DEFAULT_COUNT);
      setSlotPresses(0);
      // Read the taken times again next time: this post holds one now.
      setSlotData(null);
      // Task 7 — every connected platform defaults back to selected for the
      // next post.
      setDeselected(new Set());
      setTiktokMetadata({
        privacyLevel: "",
        disableComment: true,
        disableDuet: true,
        disableStitch: true,
      });
      setTiktokCommercialEnabled(false);
      setYoutubeMetadata({ privacyStatus: initialYoutubePrivacy, madeForKids: false });
      setGoogleMetadata(initialGoogleMetadata());
      setGoogleBoxOpen(false);
      setGoogleMemory(initialGoogleMemory());
      // A Story never carries over to the next post: both go back to Feed.
      const startPlacements = initialPlacements();
      setInstagramPlacement(startPlacements.instagram);
      setFacebookPlacement(startPlacements.facebook);
      setUploadLoading(false);
    } catch (err: unknown) {
      if (err instanceof SingleUploadAbortedError) {
        const stop = await err.stop;
        // The page was left: nothing to show, and nothing to set.
        if (stop === "left") return;
        setUploadLoading(false);
        toast.error(
          singleUploadStoppedText(stop, submitButtonLabel({ mode: publishMode, noFile: false, loading: false })),
        );
        return;
      }
      // Nothing is cleared: the person's post stays as it was (lib/postSubmitFailure.ts).
      toast.error(submitErrorText(err));
      setUploadLoading(false);
    }
  }


  // R65 new-customer L1: Enter in a field the lock then disables (Publish at,
  // alt text, a Google field) left focus on the page body for the whole send.
  // Focus moves to the submit button, which keeps it while loading
  // (aria-disabled, ui/button.tsx); focus anywhere else is left alone. Read in
  // a layout effect, before the browser lets go of the disabled control. Only
  // the lock disables a control while it holds focus, so no other check is needed.
  const formRef = useRef<HTMLFormElement>(null);
  const barSubmitRef = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (!sendLocksFields) return;
    const focused = document.activeElement;
    if (!focused || focused === document.body || !focused.matches(":disabled")) return;
    // Only one of the two shows (md and up, or the phone's bar); a hidden one takes no focus.
    const formSubmit = formRef.current?.querySelector<HTMLButtonElement>('button[type="submit"]') ?? null;
    for (const button of [formSubmit, barSubmitRef.current]) {
      button?.focus();
      if (button && document.activeElement === button) return;
    }
  }, [sendLocksFields]);

  // R33 pages L2: the press's own checks on the form as it is now (pressRefusalLine).
  const sendCheck: ComposerSendCheck = {
    fileBlock:
      preparingFile || sharedPendingNow || reuseLoading
        ? fileSubmitBlock({
            preparingFile,
            sharedFilePending: sharedPendingNow,
            reuseLoading,
            preparingPhotos: false,
            photosNotReady: false,
          })
        : null,
    untouched: pageState === "untouched",
    noFile,
    caption: uploadCaption,
    ownCaptionWritten: Object.values(platformOverrides ?? {}).some((text) => (text ?? "").trim() !== ""),
    selectedCount: selectedPlatforms.length,
    allDisabled: platformChoices.every((choice) => choice.disabledReason !== null),
    googleNeedsLocation,
    hasMedia: Boolean(reuseItem || uploadFile || photoSet.length > 0),
    photosNotReady: photoSet.length > 0 && !photoSetReady(photoSet),
    captionOver,
    storyLengthRefusal,
    mode: publishMode,
    scheduledFor: scheduledForLocal,
    repeatShort: repeatOn && repeatDates.length < REPEAT_MIN_COUNT,
  };
  // Once the check passes the press's refusal is over (React's set-state-while-rendering).
  const keptRefusal = pressRefusalKept(pressRefusal, sendCheck);
  if (keptRefusal !== pressRefusal) setPressRefusal(keptRefusal);
  const shownUploadError = formLineShown(uploadError, keptRefusal, sendCheck);
  /** A refused press: its line is the live check from now on (formLineShown). */
  const refuse = (refusal: PressRefusal) => {
    setUploadError(null);
    setPressRefusal(refusal);
  };

  async function handleUploadSubmit(event: React.FormEvent) {
    event.preventDefault();
    // Only opens the box, so its message shows; what the press does next is unchanged.
    if (googleBoxOpensOnSubmit({ shown: googleOptionsShown, metadata: googleMetadata })) setGoogleBoxOpen(true);
    // The order of these first checks is submitFirstStep's.
    const first = submitFirstStep({
      pageState,
      fileLost: fileLostShown ? fileLost : "none",
      fileBlock: sendCheck.fileBlock,
      connected: connectedPlatforms,
    });
    if (first.countsAsTry) setTriedSend(true);
    // A file just went away: the first press stops here, with the notice (and
    // any error beside it) still showing, so the person sees it before a dialog.
    // Only this stop marks it seen: an untouched page's press leaves it fresh
    // for the press after text is typed (R52 L2).
    if (first.stop === "file-lost") {
      fileEvent({ type: "pressed" });
      // The press did nothing else, so say why.
      toast.error(FILE_LOST_PRESS_TOAST);
      return;
    }
    setUploadError(null);
    setPressRefusal(null);
    setShowSuccess(false);
    setPressCount((count) => count + 1);
    const pressedAt = pressClock();

    if (first.stop === "wait") {
      refuse({ kind: "send", at: pressedAt });
      return;
    }

    // Nothing to send yet: say so by the button (untouchedSubmitMessage).
    if (first.stop === "untouched") {
      setUntouchedPressed(true);
      return;
    }

    if (composerSendRefusalBeforeDisclosure(sendCheck)) {
      refuse({ kind: "send", at: pressedAt });
      return;
    }

    const tiktokCommercialBlocked =
      tiktokSelected &&
      tiktokCommercialEnabled &&
      !tiktokMetadata.brandedContent &&
      !tiktokMetadata.brandOrganic;
    if (tiktokCommercialBlocked) {
      setUploadError(TIKTOK_DISCLOSURE_INCOMPLETE_TEXT);
      return;
    }
    // The form can also be submitted directly. Its buttons already show this reason.
    if (tiktokBlock) return;

    if (composerSendRefusalAfterDisclosure(sendCheck, pressedAt)) {
      refuse({ kind: "send", at: pressedAt });
      return;
    }

    // Ruling R5 (2026-11-01 audit): a TikTok privacy level is required whenever
    // TikTok is a SELECTED target, for EVERY intent. It used to be asked for only
    // on "Publish now", so a scheduled or draft TikTok post silently went out
    // as SELF_ONLY. A deselected (or media-incompatible) TikTok isn't published
    // to, so it needs none. POST /api/posts enforces the same rule. Runs BEFORE
    // the publish-now confirmation dialog below so the dialog only ever opens
    // on an already-valid form.
    if (isTikTokPrivacyMissing(selectedPlatforms, tiktokMetadata)) {
      setTiktokPrivacyError(TIKTOK_PRIVACY_REQUIRED_MESSAGE);
      toast.error(TIKTOK_PRIVACY_REQUIRED_MESSAGE);
      return;
    }

    // Immediate publishes can't be undone once sent — confirm first. A text post
    // is also confirmed when scheduled; a draft and a scheduled post with a file
    // submit directly, as before.
    if (needsSubmitConfirm({ mode: publishMode, noFile })) {
      setPostTextAtConfirm(postTextNow());
      setConfirmPublishOpen(true);
      return;
    }
    await performSubmit();
  }

  async function handleEnhanceCaption() {
    if (!uploadCaption.trim()) {
      refuse({ kind: "enhance" });
      return;
    }

    // R38 new-customer M1: the answer replaces the box only while it reads as
    // it did here and the post hasn't been saved since (useCaptionBox); the box
    // stays editable, and what is typed meanwhile is kept.
    const press = captionBox.pressed(null);
    // Let go by a form reset or (R40) a change to the box; aborted after
    // AI_REQUEST_TIMEOUT_MS (useCaptionBox).
    const request = captionBox.aiRequestStarted({
      media: false,
      automatic: false,
      intoCaption: { press, overwrite: true },
    });
    try {
      setEnhancingCaption(true);
      setUploadError(null);

      // One request for both AI buttons (lib/captionRequest.ts): a failure is
      // a sentence that the caption is unchanged, or the route's own text.
      const result = await requestCaption(
        "/api/posts/enhance-caption",
        { workspaceId, caption: uploadCaption },
        "enhancedCaption",
        undefined,
        request.signal,
      );
      if (!request.live()) return;
      if (!result.ok) {
        console.error("Error enhancing caption:", result.error);
        toast.error(result.error);
        return;
      }

      captionBox.answered(press, { caption: result.caption, selectedNow: null, overwrite: true, fromMedia: false });
    } catch (err: unknown) {
      console.error("Error enhancing caption:", err);
      if (request.live()) toast.error(CAPTION_FAILED_MESSAGE);
    } finally {
      setEnhancingCaption(false);
      request.done();
    }
  }

  const isImagePreview = uploadFile?.type.startsWith("image/") ?? false;
  const isVideoPreview = uploadFile?.type.startsWith("video/") ?? false;

  // Roadmap Phase 7 — same media the sections above already preview, reused
  // (never re-uploaded) for the per-platform preview cards: the reused
  // MediaItem's public blob URL in reuse mode, else the local object-URL
  // preview of the freshly attached file.
  const activeMediaUrl = reuseItem ? reuseItem.storageLocation : previewUrl;
  const captionSource = captionFromMediaSource({ photoSet, uploadedBlob, reuseItem });

  // G1 review: what the confirmation says about platforms not sent.
  const banner = notSentBanner(notSent);
  const submittedText = submittedBanner({ mode: submittedMode, awaitingApproval, seriesCount: submittedSeriesCount });

  // Review of R29 pages L6: the first child of every view below, so React
  // keeps this one region mounted while the views change around it.
  const libraryStatus = <LibraryFileStatus loading={libraryStatusReady && reuseLoading} />;
  // R39 new-customer M1: the page's one status line also says why the submit waits for the AI.
  const aiWritingMessage = captionBox.aiWait;
  const untouchedStatus = <UntouchedSubmitStatus message={untouchedMessage ?? aiWritingMessage} />;

  // `composerGate` (computed above the hooks that need it). The `loading`
  // branch exists because rendering the full form during the first fetch let
  // the user attach a file (the blob upload even ran) that the
  // zero-connection CTA below then silently discarded when the fetch
  // resolved. Both early returns sit after every hook, so hook order is
  // unaffected.
  if (composerGate === "loading") {
    // Same placeholder the Suspense boundary below shows, so first paint and
    // connections-loading are visually indistinguishable.
    return (
      <>
        {libraryStatus}
        {untouchedStatus}
        <CreatePostFormSkeleton status="Loading your connections…" />
      </>
    );
  }

  // The connections request failed (2026-11-01 audit). The form can't help
  // here: with no platforms known it would render empty and every submit would
  // fail "Select at least one platform". Say what happened and let the user
  // retry; a retry flips the gate back to the loading skeleton.
  if (composerGate === "error") {
    return (
      <>
      {libraryStatus}
      {untouchedStatus}
      <Card className="p-6">
        <Alert variant="danger" title="Couldn't load your connections">
          {/* R27 MM4: the loading skeleton replaces Retry; focus goes to the next Retry or on, never the body. */}
          <LoadError
            message={connectionsError ?? CONNECTIONS_FAILED_TEXT}
            detail="We need them to know which platforms you can post to."
            retryRef={connectionsRetryRef}
            onRetry={(event) => {
              focusAfterPress(event.currentTarget, () => connectionsRetryRef.current);
              reloadConnections();
            }}
          />
        </Alert>
      </Card>
      </>
    );
  }

  // With nothing connected there is no submit path at all — publish, schedule
  // and save-draft are each disabled — so rendering the form underneath the
  // connect CTA only invites the user to fill in a post that can never go
  // anywhere. Show the CTA on its own instead. It also covers the reuse flow
  // (arriving from Media -> "Use in new post"), where posting is equally
  // impossible.
  if (composerGate === "connect") {
    return (
      <>
        {libraryStatus}
        {untouchedStatus}
        <NothingConnectedState isMember={isMember} />
      </>
    );
  }

  // Publish-now confirmation copy — a held member's post is submitted for
  // review, not published (lib/composerConfirm.ts).
  const confirmCopy: ComposerConfirmCopy & { notice?: string | null } =
    noFile && publishMode !== "draft"
      ? textPostConfirmCopy({
          mode: publishMode,
          holdsForApproval,
          platforms: selectedPlatforms.map(platformLabel),
          notice: textNotice,
          whenText: scheduleWhenText(scheduledForLocal),
          // The chosen count (a plain number): reading `repeatDates` here trips the
          // compiler's purity check on the submit handler's Date.now().
          repeatCount: repeatOn ? repeatCount : undefined,
        })
      : composerPublishConfirmCopy({
          holdsForApproval,
          platforms: selectedPlatforms.map(platformLabel),
        });

  // Read by the form's button and the phone's publish bar alike.
  const control = submitControl({
    buttonLabel: pageView.buttonLabel,
    loading: uploadLoading,
    // The text itself, not captionOver: passing that made the React compiler
    // skip this component (lint).
    caption: uploadCaption,
    tiktokBlock,
    fileBlock: fileSubmitBlock({
      preparingFile,
      sharedFilePending: sharedPendingNow,
      reuseLoading,
      preparingPhotos,
      photosNotReady: photoSet.length > 0 && !photoSetReady(photoSet),
    }),
    untouchedMessage,
    platformAlert,
    // The refused file's line is the form's too: on a phone the bar is where it is read.
    pageError: shownUploadError ?? (refusedFile ? refusedFileLine(refusedFile) : null) ?? (fileLostShown && lostFile ? lostFileLine(lostFile) : null),
    aiWait: captionBox.aiWait,
  });
  const postTextChanged = confirmPublishOpen ? postTextChangedSince(postTextAtConfirm, postTextNow()) : null;
  const captionsChanged = postTextChanged !== null;

  return (
    <>
    {libraryStatus}
    {untouchedStatus}
    <Card className="p-6">
      <form id="create-post-form" ref={formRef} onSubmit={handleUploadSubmit} className="space-y-5">
        {draftOffer ? (
          <DraftOffer
            text={draftOffer.text}
            onRestore={() => restoreDraft(draftOffer.draft)}
            onDiscard={discardDraft}
          />
        ) : draftFileAgain && !draftFileAgain.dismissed ? (
          <DraftOffer
            text={draftFileAgainText(draftFileAgain.media.name, draftFileAgain.captionBack)}
            onDismiss={(event) => {
              // The button goes with the line: focus moves to the caption, which came back with it.
              focusAfterPress(event.currentTarget, () => document.getElementById("post-caption"));
              setDraftFileAgain((current) => (current ? { ...current, dismissed: true } : current));
            }}
          />
        ) : null}
        {showSuccess && dispatchFailed && (
          <div ref={successRef} className="scroll-mt-24">
            <Alert variant="warning" title="Publishing didn't start">
              <div className="flex flex-col items-start gap-2">
                <p>{dispatchFailed}</p>
                <Link
                  href="/activity"
                  className={buttonVariants({ variant: "outline", size: "sm" })}
                >
                  View activity
                </Link>
              </div>
            </Alert>
          </div>
        )}

        {showSuccess && !dispatchFailed && banner?.kind === "warning" && (
          <div ref={successRef} className="scroll-mt-24">
            <Alert variant="warning" title={banner.title}>
              <div className="flex flex-col items-start gap-2">
                <p>{banner.text}</p>
                <Link href="/activity" className={buttonVariants({ variant: "outline", size: "sm" })}>
                  View activity
                </Link>
              </div>
            </Alert>
          </div>
        )}

        {showSuccess && alreadyCreated && (
          <div ref={successRef} className="scroll-mt-24">
            <Alert variant={alreadyCreated.problem ? "warning" : "success"} title={alreadyCreated.title}>
              <div className="flex flex-col items-start gap-2">
                <p>{alreadyCreated.text}</p>
                <Link href={alreadyCreated.href} className={buttonVariants({ variant: "outline", size: "sm" })}>
                  {alreadyCreated.href === "/activity" ? "View activity" : "View queue"}
                </Link>
              </div>
            </Alert>
          </div>
        )}

        {showSuccess && !alreadyCreated && !dispatchFailed && banner?.kind !== "warning" && (
          <div ref={successRef} className="scroll-mt-24">
            <Alert variant="success" title={submittedText.title}>
              <div className="flex flex-col items-start gap-2">
                <p>{submittedText.text}</p>
                {banner?.kind === "line" ? <p>{banner.text}</p> : null}
                {submittedToTikTok && submittedMode !== "draft" && !awaitingApproval ? (
                  <p>
                    TikTok: after publishing, it may take a few minutes for your video to process and
                    be visible on your profile.
                  </p>
                ) : null}
                <Link
                  href={postDestination(submittedMode, awaitingApproval) === "activity" ? "/activity" : "/queue"}
                  className={buttonVariants({ variant: "outline", size: "sm" })}
                >
                  {postDestination(submittedMode, awaitingApproval) === "activity"
                    ? "View activity"
                    : "View queue"}
                </Link>
              </div>
            </Alert>
          </div>
        )}

        {shownUploadError && <Alert ref={uploadErrorRef} tabIndex={-1} variant="danger" className="scroll-mt-24">{shownUploadError}</Alert>}
        {refusedFile ? <Alert variant="danger">{refusedFileLine(refusedFile)}</Alert> : null}
        {fileLostShown && lostFile ? <Alert variant="danger">{lostFileLine(lostFile)}</Alert> : null}

        <div className="space-y-1.5">
          {reuseItem ? (
            // Roadmap Phase 2 — reuse mode: preview the already-persisted
            // MediaItem from its storageLocation and skip the upload UI
            // entirely (no `id="post-media"` control exists in this branch,
            // so this uses a plain label-styled <p>, not <Label htmlFor>).
            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <p className="text-sm font-medium text-foreground">Media</p>
                {/* R65 publishing-flow L1: a reuse send never waits on an upload, so
                    nothing stops it; dismissing the item mid-send would post the
                    item anyway and lose it from the form. */}
                <button
                  type="button"
                  onClick={handleDismissReuse}
                  disabled={sendLocksFields}
                  className="text-xs font-medium text-primary underline-offset-4 enabled:hover:underline disabled:cursor-not-allowed disabled:opacity-50"
                >
                  Use a different file instead
                </button>
              </div>
              {reuseItem.mimeType.startsWith("image/") ? (
                // eslint-disable-next-line @next/next/no-img-element -- remote (already-public) Vercel Blob URL preview; same bounded-size pattern as the local object-URL preview below
                <img
                  src={reuseItem.storageLocation}
                  alt={`Preview of ${reuseItem.originalFilename}`}
                  className="max-h-64 w-auto rounded-[var(--radius)] border border-border object-contain"
                />
              ) : reuseItem.mimeType.startsWith("video/") ? (
                <video
                  key={`preview-${reuseItem.storageLocation}`}
                  src={reuseItem.storageLocation}
                  controls
                  preload="metadata"
                  onLoadedMetadata={readVideoMetadata}
                  onDurationChange={readVideoDuration}
                  onSeeked={finishLengthProbe}
                  onTimeUpdate={finishLengthProbe}
                  onError={readVideoError}
                  className="max-h-64 w-full rounded-[var(--radius)] border border-border"
                />
              ) : null}
              {coverPicker}
              <p className="break-all text-xs text-muted-foreground">
                {reuseItem.originalFilename} &middot; {formatBytes(reuseItem.sizeBytes)}
              </p>
              {reuseItem.mimeType.startsWith("image/") && (
                <PhotoDescriptionField
                  id="post-alt-text"
                  label="Describe this photo (alt text)"
                  value={singleAltText}
                  onChange={setSingleAltText}
                  onWrite={() =>
                    describeSinglePhoto(reusedItemBlob(reuseItem), reuseItem)
                  }
                  disabled={sendLocksFields}
                />
              )}
            </div>
          ) : reuseLoading ? (
            <div className="space-y-2" aria-hidden>
              <Skeleton className="h-4 w-24" />
              <Skeleton className="h-48 w-full max-w-sm" />
            </div>
          ) : (
            <>
              {/* 07c: with two or more photos the main input is hidden, so a
                  pick there can't silently replace the set; "Add photos" and
                  "Remove all" take its place. */}
              {photoSet.length < 2 ? (
                <>
                  <Label htmlFor="post-media">Media file (image or video)</Label>
                  <Input
                    key={fileInputKey}
                    id="post-media"
                    type="file"
                    accept="video/*,image/*"
                    multiple
                    disabled={preparingPhotos}
                    onChange={(event) => {
                      // One file (or none) takes today's path unchanged.
                      const files = Array.from(event.target.files ?? []);
                      if (files.length > 1) void attachPickedPhotos(files, true);
                      else void attachPickedFile(files[0] ?? null);
                    }}
                    className="cursor-pointer"
                  />
                  {mediaOptionalHint({ noFile, connected: connectedPlatforms }) ? (
                    <p className="text-xs text-muted-foreground">{MEDIA_OPTIONAL_HINT}</p>
                  ) : null}
                </>
              ) : (
                <p className="text-sm font-medium text-foreground">Photos</p>
              )}

              {photoSet.length > 0 && (
                <AttachedPhotos
                  photos={photoSet}
                  onRemove={removeAttachedPhoto}
                  onMove={moveAttachedPhoto}
                  onRetry={retryAttachedPhoto}
                  onRemoveAll={removeAllPhotos}
                  removeAllClearsCaption={removeAllClearsTheCaption}
                  onDescribe={(key, text) => changePhotoSet((prev) => patchPhoto(prev, key, { altText: text }))}
                  writeDescription={writePhotoDescription}
                  disabled={sendLocksFields}
                  toInstagram={selectedPlatforms.includes("instagram")}
                />
              )}
              <PreparingPhotosStatus photos={photoSet} />

              {photoSet.length === 0 && uploadFile && previewUrl && (
                <div className="mt-2 space-y-2">
                  {isImagePreview ? (
                    // eslint-disable-next-line @next/next/no-img-element -- local object-URL preview; next/image would need remote host config
                    <img
                      src={previewUrl}
                      alt={`Preview of ${uploadFile.name}`}
                      className="max-h-64 w-auto rounded-[var(--radius)] border border-border object-contain"
                    />
                  ) : isVideoPreview ? (
                    <video
                      key={`preview-${previewUrl}`}
                      src={previewUrl}
                      controls
                      preload="metadata"
                      onLoadedMetadata={readVideoMetadata}
                      onDurationChange={readVideoDuration}
                      onSeeked={finishLengthProbe}
                      onTimeUpdate={finishLengthProbe}
                      onError={readVideoError}
                      className="max-h-64 w-full rounded-[var(--radius)] border border-border"
                    />
                  ) : null}
                  {coverPicker}
                  <p className="break-all text-xs text-muted-foreground">
                    {uploadFile.name} &middot; {formatBytes(uploadFile.size)}
                  </p>
                  {isImagePreview && (
                    <PhotoDescriptionField
                      id="post-alt-text"
                      label="Describe this photo (alt text)"
                      value={singleAltText}
                      onChange={setSingleAltText}
                      onWrite={uploadedBlob ? () => describeSinglePhoto(uploadedBlob, uploadFile) : null}
                      disabled={sendLocksFields}
                    />
                  )}
                </div>
              )}

              {uploadProgress !== null && (
                <div className="mt-2 space-y-1">
                  <div className="flex items-center justify-between text-xs text-muted-foreground">
                    <span>Uploading&hellip;</span>
                    <span>{Math.round(uploadProgress)}%</span>
                  </div>
                  <div
                    role="progressbar"
                    aria-label="Upload progress"
                    aria-valuenow={Math.round(uploadProgress)}
                    aria-valuemin={0}
                    aria-valuemax={100}
                    className="h-2 w-full overflow-hidden rounded-full bg-muted"
                  >
                    <div
                      className="h-full rounded-full bg-primary transition-all duration-200"
                      style={{ width: `${uploadProgress}%` }}
                    />
                  </div>
                  {/* R92-U safari polish: a locked phone stops a big video's upload. */}
                  {uploadFile && keepScreenOnWhileUploading(uploadFile.size) ? (
                    <p className="text-xs text-muted-foreground">{KEEP_SCREEN_ON_MESSAGE}</p>
                  ) : null}
                </div>
              )}

              {/* 07c: more photos, up to 10. Offered once a single photo has
                  uploaded, or for a set below the limit. */}
              {(photoSet.length > 0
                ? photoSet.length < MAX_POST_MEDIA
                : Boolean(uploadFile && uploadedBlob && MULTI_PHOTO_MIME_TYPES.includes(uploadFile.type))) && (
                <AddPhotosButton
                  disabled={preparingPhotos}
                  onPick={(files) => void attachPickedPhotos(files, false)}
                />
              )}
            </>
          )}
        </div>

        <div className="space-y-1.5">
          <div className="flex flex-wrap items-end justify-between gap-2">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="post-caption">Caption</Label>
              <label className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
                <input
                  type="checkbox"
                  className="h-3.5 w-3.5 rounded border-input accent-[var(--primary)]"
                  checked={autoCaptionEnabled}
                  onChange={(event) => {
                    autoCaptionRef.current = event.target.checked;
                    setAutoCaptionEnabled(event.target.checked);
                    // Lead review: an automatic caption under way is let go at once.
                    if (!event.target.checked) captionBox.letGoAiRequests((kind) => kind.automatic);
                  }}
                />
                <span>Generate a caption when media is added</span>
              </label>
            </div>
            {/* R27 pages L12: at 375 px the two buttons don't fit on one line. */}
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() =>
                  runAutoCaptionFromMedia({
                    overwrite: true,
                    blobOverride: captionSource.blob ?? undefined,
                    fileOverride: captionSource.file,
                  })
                }
                loading={autoCaptionLoading}
                disabled={!captionSource.blob || sendLocksFields}
              >
                {!autoCaptionLoading && <Sparkles className="h-4 w-4" aria-hidden />}
                Caption from media
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={handleEnhanceCaption}
                loading={enhancingCaption}
                disabled={!uploadCaption.trim() || sendLocksFields}
              >
                {!enhancingCaption && <Sparkles className="h-4 w-4" aria-hidden />}
                Improve caption
              </Button>
            </div>
          </div>
          {/* 2026-11-01 scale audit (jobs, event size): no `maxLength` - it would
              silently truncate a paste; the counter + disabled submit make
              the cap visible instead. */}
          <Textarea
            id="post-caption"
            value={uploadCaption}
            onChange={(event) => setUploadCaption(event.target.value)}
            disabled={sendLocksFields}
            rows={3}
            placeholder="What do you want to say with this post?"
            aria-invalid={captionOver || undefined}
            aria-describedby="post-caption-count"
          />
          <CaptionCounter id="post-caption-count" text={uploadCaption} />
          {captionStoryNote ? <p className="text-xs text-muted-foreground">{captionStoryNote}</p> : null}
        </div>

        <PlatformCaptionEditor
          idPrefix="post-platform-caption"
          platforms={queueEditorPlatforms(selectedPlatforms, placements.storyOnly).shown}
          caption={uploadCaption}
          overrides={platformOverrides}
          onChange={setPlatformOverrides}
          footer={footerSettings}
          disabled={sendLocksFields}
          workspaceId={workspaceId}
          formGeneration={captionBox.formGeneration}
          aiRequestStarted={captionBox.aiRequestStarted}
        />

        {tiktokSelected && activeMimeType && (
          <TikTokPostSettings
            metadata={tiktokMetadata}
            onChange={setTiktokMetadata}
            isVideo={activeMimeType.startsWith("video/")}
            privacyError={tiktokPrivacyError}
            commercialContentEnabled={tiktokCommercialEnabled}
            onCommercialContentEnabledChange={setTiktokCommercialEnabled}
            videoDurationSec={videoDurationSec}
            onBlockingChange={setTiktokBlockingReason}
          />
        )}
        {youtubeSelected && activeMimeType && (
          <YouTubePostSettings
            metadata={youtubeMetadata}
            onChange={setYoutubeMetadata}
            disabled={sendLocksFields}
          />
        )}
        {youtubeSelected && activeMimeType && (youtubeTitle || youtubeTagsNote) ? (
          <div className="space-y-1">
            {youtubeTitle ? <p className="break-words text-xs text-muted-foreground">{youtubeTitle}</p> : null}
            {youtubeTagsNote ? <p className="text-xs text-muted-foreground">{youtubeTagsNote}</p> : null}
          </div>
        ) : null}
        {googleOptionsShown && (
          <GooglePostBox
            metadata={googleMetadata}
            onChange={setGoogleMetadata}
            memory={googleMemory}
            onMemoryChange={setGoogleMemory}
            open={googleBoxOpen}
            onOpenChange={setGoogleBoxOpen}
            disabled={sendLocksFields}
          />
        )}
        {googlePhone ? <p className="text-xs text-muted-foreground">{googlePhone}</p> : null}
        {(selectedPlatforms.includes("instagram") || instagramStoryTooLarge) && activeMimeType && (
          <StoryPlacementSettings
            platform="instagram"
            choice={instagramChoice}
            fileCount={attachedFileCount}
            videoDurationSec={activeVideoDurationSec}
            onChange={setInstagramPlacement}
            disabled={sendLocksFields}
          />
        )}
        {instagramWidthNote ? <p className="text-xs text-muted-foreground">{instagramWidthNote}</p> : null}
        {selectedPlatforms.includes("facebook_page") && activeMimeType && (
          <StoryPlacementSettings
            platform="facebook_page"
            choice={facebookChoice}
            fileCount={attachedFileCount}
            videoDurationSec={activeVideoDurationSec}
            onChange={setFacebookPlacement}
            disabled={sendLocksFields}
          />
        )}

        {/* Task 7 — per-post platform targeting: defaults to every connected
            platform selected; unchecking one excludes it from the preview
            below, the TikTok/YouTube settings panels above, and the publish
            request. */}
        {connectedPlatforms.length > 0 ? (
          <fieldset className="space-y-1.5">
            <legend className="text-sm font-medium text-foreground">Publish to</legend>
            <div className="flex flex-wrap gap-2">
              {platformChoices.map(({ platform, checked, disabledReason }) => {
                const disabled = disabledReason !== null;
                const reasonId = `post-platform-${platform}-reason`;
                return (
                  <label
                    key={platform}
                    className={cn(
                      "inline-flex items-center gap-2 rounded-[var(--radius)] border px-3 py-1.5 text-sm transition-colors",
                      disabled
                        ? "cursor-not-allowed border-input text-muted-foreground opacity-60"
                        : sendLocksFields
                          ? checked
                            ? "cursor-not-allowed border-primary/40 bg-primary/10 text-foreground opacity-50"
                            : "cursor-not-allowed border-input text-muted-foreground opacity-50"
                          : checked
                            ? "cursor-pointer border-primary/40 bg-primary/10 text-foreground"
                            : "cursor-pointer border-input text-muted-foreground hover:text-foreground",
                    )}
                  >
                    <input
                      type="checkbox"
                      className="h-3.5 w-3.5 rounded border-input accent-[var(--primary)]"
                      checked={checked}
                      disabled={disabled || sendLocksFields}
                      aria-describedby={disabled ? reasonId : undefined}
                      onChange={(event) => {
                        setDeselected((prev) => {
                          const next = new Set(prev);
                          if (event.target.checked) next.delete(platform);
                          else next.add(platform);
                          return next;
                        });
                      }}
                    />
                    {platformLabel(platform)}
                    {disabled ? (
                      <span id={reasonId} className="text-xs">
                        ({disabledReason})
                      </span>
                    ) : null}
                  </label>
                );
              })}
            </div>
            {platformAlert ? (
              <p className="text-xs text-destructive" role="alert">
                {platformAlert}
              </p>
            ) : null}
            {multiPhotoPlatformNotes(selectedPlatforms, photoSet.length).map((note) => (
              <p key={note.platform} className="text-xs text-muted-foreground">
                {note.text}
              </p>
            ))}
            {publicRefusalLine ? <p className="text-xs text-foreground">{publicRefusalLine}</p> : null}
          </fieldset>
        ) : null}

        {/* Roadmap Phase 7 — live per-platform preview (spec §7.1): caption
            with footer, media thumbnail, and char-limit feedback for every
            SELECTED platform (Task 7 — narrowed from every connected platform
            to the chosen subset). Recomputed on every render, so it updates
            as the user types. */}
        <PlatformPreviewList
          key={postsSaved}
          platforms={selectedPlatforms}
          caption={uploadCaption}
          overrides={previewOverrides}
          user={footerSettings}
          mediaUrl={activeMediaUrl}
          mediaMimeType={activeMimeType}
          mediaCount={photoSet.length}
          storyOnly={placements.storyOnly}
        />

        {/* Roadmap Phase 5 — publish timing: now / schedule / draft. */}
        <div className="space-y-3 pt-1">
          <div className="space-y-1.5">
            <span className="block text-sm font-medium text-foreground">
              When to publish
            </span>
            <div
              role="group"
              aria-label="When to publish"
              className="inline-flex flex-wrap gap-0.5 rounded-[var(--radius)] border border-input p-0.5"
            >
              {(
                [
                  ["now", "Publish now"],
                  ["schedule", "Schedule"],
                  ["draft", "Save draft"],
                ] as const
              ).map(([mode, label]) => (
                <button
                  key={mode}
                  type="button"
                  aria-pressed={publishMode === mode}
                  disabled={sendLocksFields}
                  onClick={() => setPublishMode(mode)}
                  className={cn(
                    "rounded-[calc(var(--radius)-0.125rem)] px-3 py-1.5 text-sm font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50",
                    publishMode === mode
                      ? "bg-primary text-primary-foreground"
                      : "text-muted-foreground enabled:hover:text-foreground",
                  )}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          {publishMode === "schedule" && (
            <div className="space-y-1.5">
              <Label htmlFor="post-schedule">Publish at</Label>
              <div className="flex flex-wrap items-center gap-2">
                <input
                  id="post-schedule"
                  type="datetime-local"
                  value={scheduledForLocal}
                  min={minScheduleLocal || undefined}
                  disabled={sendLocksFields}
                  onChange={(event) => {
                    setScheduledForLocal(event.target.value);
                    setSlotPresses(0);
                  }}
                  className={cn(fieldBaseClasses, "h-10 w-auto px-3 py-2")}
                />
                {slotData && slotData !== "error" ? (
                  "refused" in slotData ? (
                    <Alert variant="warning">{slotData.refused}</Alert>
                  ) : slotData.slots.length > 0 ? (
                    <Button type="button" variant="outline" size="sm" onClick={fillNextFreeSlot} disabled={sendLocksFields}>
                      Next free slot
                    </Button>
                  ) : (
                    <SetPostingTimesPrompt isMember={isMember} />
                  )
                ) : null}
              </div>
              <p className="text-xs text-muted-foreground">
                Times are in {localTimeZoneLabel()} (your browser&apos;s timezone). Posts go out at that time or up to about 10 minutes after.
              </p>
              <RepeatControls
                repeat={repeat}
                onRepeatChange={setRepeat}
                count={repeatCount}
                onCountChange={setRepeatCount}
                storyChosen={storyChosen}
                locked={sendLocksFields}
                dates={repeatDates}
                cautionNote={pageView.repeatNote}
              />
            </div>
          )}

          {/* TikTok guideline 4: the declaration sits right before the button.
              Below md the button is the bar's, which carries its own line, so
              this one hides with the form's button (one line read, not two). */}
          {tiktokSelected ? (
            <div className="hidden md:block">
              <TikTokConsentDeclaration brandedContent={tiktokMetadata.brandedContent === true} />
            </div>
          ) : null}

          {fileLostShown ? (
            <Alert variant="warning">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <p>{fileLostMessage(connectedPlatforms)}</p>
                <button
                  type="button"
                  onClick={() => fileEvent({ type: "dismissed" })}
                  className="text-xs font-medium text-primary underline-offset-4 hover:underline"
                >
                  Dismiss
                </button>
              </div>
            </Alert>
          ) : null}
          {textNotice ? <p className="text-sm font-medium text-foreground">{textNotice}</p> : null}

          <div className="flex flex-wrap items-center gap-3">
            {/* No `disabled` for the zero-connection case: the gate above
                returns early, so the form only renders once at least one
                platform is connected. The span carries the hover text: a
                disabled button gets no hover events in every browser.
                Below md the publish bar takes its place (hidden, not just
                covered), so a screen reader meets one submit control. */}
            <span title={tiktokBlock ?? undefined} className="hidden md:inline">
            <Button type="submit" loading={control.loading} disabled={control.disabled}>
              {control.label}
            </Button>
            </span>
            {/* R27 pages L9, R30 PP2: screen readers hear untouchedStatus, on the page from the first render. */}
            <p className="text-sm text-muted-foreground empty:sr-only" aria-hidden>
              {untouchedMessage}
            </p>
            {tiktokBlock ? (
              <p className="text-sm text-muted-foreground" role="status">
                TikTok: {tiktokBlock}
              </p>
            ) : null}
            {/* Below md the publish bar says it (control.reason). Screen
                readers hear it from the page's status line (untouchedStatus). */}
            {aiWritingMessage ? (
              <p className="hidden text-sm text-muted-foreground md:block" aria-hidden>
                {aiWritingMessage}
              </p>
            ) : null}
          </div>
        </div>
      </form>

      {/* Task 7 — publish-now confirmation: immediate posts publish right
          away and can't be undone here, so confirm the target platforms
          (and any per-platform privacy) before performSubmit actually
          fires. Schedule/draft submit directly without this dialog. */}
      <ConfirmDialog
        open={confirmPublishOpen}
        onOpenChange={setConfirmPublishOpen}
        title={confirmCopy.title}
        description={
          <span className="block space-y-1">
            <span className="block">{confirmCopy.lead}</span>
            {confirmCopy.notice ? <span className="block font-medium">{confirmCopy.notice}</span> : null}
            {selectedPlatforms.includes("youtube") ? (
              <span className="block">
                YouTube privacy: {YOUTUBE_PRIVACY_LABELS[youtubeMetadata.privacyStatus] ?? youtubeMetadata.privacyStatus}
              </span>
            ) : null}
            {/* R85: named only when Yes, the choice that changes what YouTube allows. */}
            {selectedPlatforms.includes("youtube") && youtubeMetadata.madeForKids === true ? (
              <span className="block">YouTube: made for kids</span>
            ) : null}
            {selectedPlatforms.includes("tiktok") && tiktokMetadata.privacyLevel ? (
              <span className="block">TikTok privacy: {TIKTOK_PRIVACY_LABELS[tiktokMetadata.privacyLevel] ?? tiktokMetadata.privacyLevel}</span>
            ) : null}
            {/* TikTok guideline 4: the declaration also sits right above this
                dialog's Publish button. */}
            {selectedPlatforms.includes("tiktok") ? (
              <TikTokConsentDeclaration brandedContent={tiktokMetadata.brandedContent === true} />
            ) : null}
            {confirmCopy.trail ? <span className="block">{confirmCopy.trail}</span> : null}
            {tiktokBlock ? <span role="alert" className="block text-destructive">TikTok: {tiktokBlock}</span> : null}
            {captionsChanged ? (
              <span role="alert" className="block font-medium text-destructive">
                {captionsChangedMessage(publishMode, postTextChanged ?? "caption")}
              </span>
            ) : null}
          </span>
        }
        confirmText={confirmCopy.confirmText}
        confirmDisabled={captionsChanged || tiktokBlock !== null}
        onConfirm={async () => {
          // The line above already says why; the dialog stays open.
          if (captionsChanged || tiktokBlock !== null) throw new ConfirmFailureShown();
          await performSubmit();
        }}
      />
      <PublishBar
        submitRef={barSubmitRef}
        formId="create-post-form"
        control={control}
        dialogOpen={confirmPublishOpen}
        tiktokDeclaration={barTikTokDeclaration({
          selected: selectedPlatforms,
          brandedContent: tiktokMetadata.brandedContent === true,
        })}
      />
    </Card>
    {/* Room under the form so the fixed bar never covers its last control. */}
    <div aria-hidden className="h-[var(--publish-bar-offset,7rem)] md:hidden" />
    </>
  );
}

const REPEAT_CHOICES: [RepeatInterval | "none", string][] = [
  ["none", "Does not repeat"],
  ["weekly", "Every week"],
  ["biweekly", "Every 2 weeks"],
  ["monthly", "Every month"],
];

/**
 * Repeat (brief 11), under the schedule time: how often and how many posts in
 * total, then the dates that will be created, in the viewer's zone.
 */
export function RepeatControls(props: {
  repeat: RepeatInterval | "none";
  onRepeatChange: (repeat: RepeatInterval | "none") => void;
  count: number;
  onCountChange: (count: number) => void;
  storyChosen: boolean;
  /** R64 fix review L1: a waiting send (sendLocksFields). */
  locked: boolean;
  dates: Date[];
  /** The caution under Repeat (repeatCautionNote), or null. */
  cautionNote: string | null;
}) {
  const { repeat, count, storyChosen, dates } = props;
  const on = repeat !== "none" && !storyChosen;
  return (
    <div className="space-y-1.5 pt-2">
      <Label htmlFor="post-repeat">Repeat</Label>
      <Select
        id="post-repeat"
        value={storyChosen ? "none" : repeat}
        disabled={storyChosen || props.locked}
        onChange={(event) => props.onRepeatChange(event.target.value as RepeatInterval | "none")}
      >
        {REPEAT_CHOICES.map(([value, label]) => (
          <option key={value} value={value}>
            {label}
          </option>
        ))}
      </Select>
      {storyChosen ? <p className="text-xs text-muted-foreground">{REPEAT_STORY_MESSAGE}</p> : null}
      {on ? (
        <div className="space-y-1.5">
          <Label htmlFor="post-repeat-count">How many times in total</Label>
          <Select
            id="post-repeat-count"
            value={String(count)}
            disabled={props.locked}
            onChange={(event) => props.onCountChange(Number(event.target.value))}
          >
            {Array.from({ length: REPEAT_MAX_COUNT - REPEAT_MIN_COUNT + 1 }, (_, i) => i + REPEAT_MIN_COUNT).map(
              (n) => (
                <option key={n} value={n}>
                  {n}
                </option>
              ),
            )}
          </Select>
          {dates.length > 0 ? (
            <div className="text-sm text-foreground">
              <p className="text-xs text-muted-foreground">This creates {dates.length} posts:</p>
              <ul className="mt-1 list-disc pl-5">
                {dates.map((date) => (
                  <li key={date.getTime()}>
                    {date.toLocaleString(undefined, {
                      weekday: "short",
                      day: "numeric",
                      month: "short",
                      year: "numeric",
                      hour: "numeric",
                      minute: "2-digit",
                    })}
                  </li>
                ))}
              </ul>
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">Pick a date and time to see the dates.</p>
          )}
          {props.cautionNote ? (
            <p className="text-xs text-muted-foreground">{props.cautionNote}</p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/** Why the single file's upload was stopped on purpose. */
type SingleUploadStop = "changed" | "removed" | "left";

/** A change of file tells its stop once it settles (attachPickedFile); leaving the page tells it at once. */
type SingleUploadStopReason = SingleUploadStop | Promise<SingleUploadStop>;

/** The single file's upload, stopped on purpose (a new pick, no file, leaving the page). */
class SingleUploadAbortedError extends Error {
  constructor(readonly stop: SingleUploadStopReason) {
    super("The upload was stopped.");
    this.name = "SingleUploadAbortedError";
  }
}

/**
 * R62 fix review L1: a pressed send whose file was changed or removed while it
 * uploaded. `pressLabel` is the submit button's own text.
 */
export function singleUploadStoppedText(stop: SingleUploadStop, pressLabel: string): string {
  return stop === "changed"
    ? `You changed the file while the post was sending, so nothing was posted. Press ${pressLabel} again with the new file.`
    : "You removed the file while the post was sending, so nothing was posted.";
}

/** Lightweight placeholder for the Suspense boundary `useSearchParams`
 * requires — resolves near-instantly since this route is already dynamic
 * (the page reads the session via `getCurrentUser`), so this is rarely, if
 * ever, actually seen. */
export function CreatePostFormSkeleton({ status = "Loading…" }: { status?: string }) {
  // R28 pages addendum L8: what is loading, for a screen reader (as
  // ReviewsLoadingList); the textless skeletons are hidden from it. R30 lead
  // review: Retry brings the skeleton back, so the line is read through the announcer.
  return (
    <Card className="p-6">
      <AnnouncedText className="sr-only" text={status} />
      <div className="space-y-5" aria-hidden>
        <Skeleton className="h-5 w-40" />
        <Skeleton className="h-24 w-full" />
        <Skeleton className="h-20 w-full" />
        <Skeleton className="h-10 w-32" />
      </div>
    </Card>
  );
}

export interface CreatePostFormProps {
  /**
   * Roadmap Phase 7 — footer settings for the Preview section, projected
   * server-side by `app/posts/new/page.tsx` (SEC-1: only companyWebsite /
   * defaultHashtags, never the full `User` row). Optional so existing/other
   * callers of `CreatePostForm` keep working unchanged.
   */
  footerSettings?: CaptionFooterUser;
  /**
   * 2026-11-01 audit — a member in a workspace that requires approval:
   * publish-now is submitted for an owner's review rather than published, so
   * the confirmation dialog says "Submit for approval". Optional; defaults to
   * the original publish-now confirmation.
   */
  holdsForApproval?: boolean;
  /**
   * 2026-11-01 audit (M3) — id of the workspace the page was rendered for,
   * sent with the create request so a workspace switched in another tab is
   * refused (409) rather than posted into. Required (final review, T9) so the
   * compiler enforces it for every caller; the API field itself stays optional
   * for other clients.
   */
  workspaceId: string;
  /** 2026-11-10 — the workspace's default Google button (app/posts/new/page.tsx). */
  googleButtonDefault?: GoogleButton | null;
  /** 2026-11-30 — the workspace's YouTube visibility for new posts (app/posts/new/page.tsx). */
  youtubePrivacyDefault?: string | null;
  /** R11-client-journey L2: the viewer is a member (app/posts/new/page.tsx); for the nothing-connected state. */
  isMember?: boolean;
  /** 2026-11-30: see CreatePostFormInnerProps (app/posts/new/page.tsx). */
  lastPublicPostRefused?: boolean;
  /** 2026-12-01: see CreatePostFormInnerProps (app/posts/new/page.tsx). */
  draftUserId?: string;
}

/**
 * `useSearchParams` (used by the reuse-mode fetch above) requires a Suspense
 * boundary around its consumer during static rendering; self-contained here
 * so the parent page (`app/posts/new/page.tsx`) doesn't need to know about
 * it — mirrors how `ConnectionsSection` wraps `LinkedInSetupDialog`.
 */
export function CreatePostForm({
  footerSettings,
  holdsForApproval,
  workspaceId,
  googleButtonDefault,
  youtubePrivacyDefault,
  isMember,
  lastPublicPostRefused,
  draftUserId,
}: CreatePostFormProps) {
  return (
    <Suspense fallback={<CreatePostFormSkeleton />}>
      <CreatePostFormInner
        footerSettings={footerSettings}
        holdsForApproval={holdsForApproval}
        workspaceId={workspaceId}
        googleButtonDefault={googleButtonDefault}
        youtubePrivacyDefault={youtubePrivacyDefault}
        isMember={isMember}
        lastPublicPostRefused={lastPublicPostRefused}
        draftUserId={draftUserId}
      />
    </Suspense>
  );
}
