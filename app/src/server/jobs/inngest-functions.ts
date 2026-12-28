import { NonRetriableError } from "inngest";
import { inngest } from "@/lib/inngest";
import { prisma } from "@/lib/db";
import { logger } from "@/lib/logger";
import { getPlatformClient } from "@/server/platforms";
import { MIN_REQUEST_WINDOW_MS, publishDeadline, remainingMs } from "@/server/platforms/publishBudget";
import { withTransientRetries } from "@/server/platforms/transientRetry";
import { buildCaptionWithFooter } from "@/lib/captionFooter";
import { platformAcceptsMedia, platformAcceptsTextOnly } from "@/lib/platformLimits";
import {
  RETENTION_MAX_BATCHES_PER_RUN,
  sweepExpiredMediaBatch,
  type RetentionBatchResult,
  type RetentionCursor,
} from "@/server/jobs/mediaRetentionBatch";
import { drainPendingBlobDeletions } from "@/server/jobs/pendingBlobDeletion";
import {
  connectionGoneFailure,
  failPendingPostJobResults,
  failPendingResultsIfStillStale,
  finishPostJob,
  PUBLISH_STALLED_FAILURE,
  RECOMPUTE_TX_MAX_WAIT_MS,
  RECOMPUTE_TX_TIMEOUT_MS,
  recomputeAndStorePostJobStatus,
  type PendingResultFailure,
} from "@/server/jobs/failPendingResults";
import {
  claimDueScheduledJobs,
  giveUpLateScheduledJobs,
  MATERIALIZE_CHUNK_SIZE,
  materializeAndDispatchChunk,
  notifyGivenUpPosts,
  reconcileStuckInProgressJobs,
  resendUnsentPublishes,
  STUCK_PASS_MAX_ERRORS_IN_A_ROW,
  type ChunkDispatchResult,
} from "@/server/jobs/scheduledScanner";
import {
  METRICS_MAX_PAGES_PER_RUN,
  METRICS_PAGE_SIZE,
  METRICS_UNITS_PER_RUN,
  isDailyFullMetricsRun,
} from "@/server/jobs/metricsScanner";
import {
  refreshYouTubeChannelTitles,
  syncYouTubeMetricsPage,
  type ChannelTitleResult,
  type MetricsPageResult,
} from "@/server/jobs/youtubeMetricsSync";
import { resolvePostCaptionSource } from "@/server/jobs/posting";
import {
  PUBLISH_PRIORITY,
  publishConcurrency,
  refreshConnectionConcurrency,
} from "@/server/jobs/publishFlowControl";
import { healResultWorkspaceIds } from "@/server/jobs/resultWorkspaceHeal";
import {
  STALE_ELIGIBLE_STATUSES,
  staleCutoff,
} from "@/server/jobs/stalePostJobs";
import { deliverPostOutcomeNotification } from "@/server/notifications/postOutcomeEmail";
import { notifyOwnersToReconnect, sendConnectionNotices } from "@/server/jobs/connectionNotices";
import { collectProblemDigests, sendProblemDigests } from "@/server/jobs/problemDigest";
import { runMondayEmails } from "@/server/jobs/mondayEmail";
import { runMonthlyReportEmails } from "@/server/jobs/monthlyReportEmail";
import { runSelfCheck } from "@/server/jobs/selfCheck";
import { NO_FILE_READABLE } from "@/server/autoFill/pick";
import { makePicturePosts, type NoPictureReason } from "@/server/autoFill/picturePosts";
import {
  AUTO_FILL_RUN_EVENT,
  bookForRun,
  captionForRun,
  collectAutoFillDue,
  markRunFailed,
  pickForRun,
  prepareAutoFillRun,
  type AutoFillRunEventData,
} from "@/server/autoFill/run";
import { sendAutoFillEmails } from "@/server/notifications/autoFillEmail";
import {
  checkReviewConnections,
  collectReviewAlertConnections,
  sendReviewAlerts,
} from "@/server/jobs/reviewAlerts";
import { syncSocialPostMetrics } from "@/server/jobs/socialMetricsSync";
import {
  HEALTH_SWEEP_PAGE_SIZE,
  FAILED_INLINE_REFRESH_SHARE_MS,
  INLINE_REFRESH_BUDGET_MS,
  inlineRefreshQueue,
  isProactiveRefreshEligible,
  proactiveRefreshWhere,
  refreshesInline,
  SWEEP_PAGE_SELECT,
  type InlineRefreshCandidate,
} from "@/server/jobs/connectionHealthSweep";
import { billingFieldsSelect, paymentsConfigured } from "@/lib/billing";
import { needsMediaMessage } from "@/lib/postTargets";
import { runBillingReminders } from "@/server/billing/reminders";
import {
  blockedResultFailure,
  splitWorkspaceStatus,
  withOperatorOwnership,
  workspaceBlock,
  type WorkspaceStatusFields,
} from "@/lib/workspaceStatus";
import { PUBLISH_UNCONFIRMED_CODE, PUBLISH_UNCONFIRMED_MESSAGE } from "@/lib/publishOutcomes";
import { errorHttpStatus, platformApiRefusedMessage, publishErrorMessage } from "@/lib/publishFailureText";
import { platformLabel } from "@/lib/platforms";
import { notifyOperator } from "@/server/notifications/operatorNotice";
import { coverFromJob, type PostCover } from "@/lib/videoCover";
import { sweepOldCovers } from "@/server/jobs/coverBlobs";
import { orphanBlobSweep } from "@/server/jobs/orphanBlobSweep";
import {
  claimResult,
  finalizeClaimedResult,
  releaseClaimForContinuation,
  releaseClaimForDeferral,
} from "@/server/jobs/resultClaim";
import {
  deferralErrorCode,
  giveUpFailure,
  MAX_CONTINUATIONS_PER_RESULT,
  resolveContinuation,
  resolveDeferral,
  runPlatformStepsWithDeferrals,
  type PlatformStepOutcome,
  type PlatformStepPlan,
} from "@/server/jobs/platformSteps";
import {
  createUploadStateStore,
  UPLOAD_INCOMPLETE,
  YOUTUBE_UPLOAD_STATE_KIND,
} from "@/server/jobs/uploadState";
import {
  CONNECTION_GONE_CODE,
  CONNECTION_RECONNECT_REQUIRED_CODE,
  refreshConnectionToken,
} from "@/server/platforms/connectionRefresh";
import {
  currentPacificMidnight,
  isRateLimitedError,
  PACIFIC_RESET_GRACE_MS,
  rateLimitedError,
  type RateLimitedError,
} from "@/server/platforms/rateLimited";
import {
  consumeYouTubeUploadSlot,
  exhaustYouTubeUploadBudget,
} from "@/server/platforms/youtubeQuota";
import type { MediaItem, Platform, User } from "@prisma/client";
import {
  loadPostMediaItems,
  POST_PHOTO_UNAVAILABLE_MESSAGE,
  PostMediaUnavailableError,
} from "@/server/jobs/postMedia";
import type {
  FacebookPostMetadata,
  GoogleBusinessPostMetadata,
  InstagramPostMetadata,
  PublishContext,
  PublishResult,
  TextPublishContext,
  TikTokPostMetadata,
  YouTubePostMetadata,
} from "@/server/platforms/types";
import type { XPostUsage } from "@/server/usage/usageLog";
import { checkXMonthlyLimit, checkYoutubeDailyLimit } from "@/server/usage/workspaceUsage";
import { X_UPLOAD_STATE_KIND } from "@/server/platforms/xClient";
import { backfillGbpLocationTitles } from "@/server/connections/gbpLocationTitle";
import { refreshLinkedInOrganizationProfiles } from "@/server/connections/linkedinData";
import { purgeStaleYouTubeMetrics } from "@/server/connections/youtubeData";
import { clearRemovedYouTubeLinks } from "@/server/connections/revokeAtPlatform";

// Step-memoized refs only — NEVER put accessToken/refreshToken in step output
// (Inngest persists step results). Publish steps re-load secrets from the DB.
interface SerializedMediaItem {
  id: string;
  createdAt: string;
  userId: string;
  storageLocation: string;
  originalFilename: string;
  mimeType: string;
  sizeBytes: number;
  baseCaption: string;
  metadata: unknown;
  perPlatformOverrides: unknown;
  deletedAt?: string | null;
}

/** Connection identity carried across steps — no OAuth secrets. */
interface ConnectionRef {
  id: string;
  platform: Platform;
}

interface PublishToPlatformArgs {
  connectionRef: ConnectionRef;
  /** Null for a post that is only text: the client's `publishText` is called. */
  mediaItem: SerializedMediaItem | null;
  /** The post's media in order (07a); `mediaItem` is the first. Empty for a text post. */
  mediaItems: SerializedMediaItem[];
  /** The text to publish (override or base caption + workspace footer). */
  caption: string;
  /** The post's base caption, no footer — YouTube's title source. */
  baseCaption: string;
  userId: string;
  resultRecordId: string;
  /** The Inngest run holding the result's claim (resultClaim.ts); every write is made under it. */
  runId: string;
  /**
   * 0 for a platform's first attempt in the run, n after its n-th rate-limit wait
   * (platformSteps.ts): decides how long the next wait is, or whether to give up.
   */
  attempt: number;
  /**
   * 0 in a platform's first step of the run, n in its n-th continuation step
   * (`<stepId>-c<n>`, platformSteps.ts): a large upload that did not fit one step
   * and resumes from its saved state (uploadState.ts).
   */
  continuation: number;
  tiktokMetadata?: TikTokPostMetadata;
  youtubeMetadata?: YouTubePostMetadata;
  googleMetadata?: GoogleBusinessPostMetadata;
  instagramMetadata?: InstagramPostMetadata;
  facebookMetadata?: FacebookPostMetadata;
  /** The video's cover from the job row (V1); absent for none. */
  cover?: PostCover;
}

/**
 * The platforms whose client sets a video's chosen cover (V1). X has no cover
 * API and TikTok's is out of scope, so they never see one.
 */
const COVER_PLATFORMS: ReadonlySet<Platform> = new Set(["youtube", "instagram", "facebook_page", "linkedin"]);

/**
 * Point a still-`pending` result at the connection that will publish it.
 * `PostJobResult.socialConnectionId` is SET NULL when its connection is removed
 * (the history outlives Disconnect / Switch account); a retry, or a publish run
 * that finds the platform reconnected since dispatch, publishes through the
 * workspace's current connection and re-links it, and a result that already
 * points there is left alone. Bookkeeping only, so a failure (e.g. the connection
 * vanished since the setup step -> FK violation) is logged and swallowed:
 * `publishToPlatform` reloads the connection itself and reports a clean
 * CONNECTION_GONE failure, which a thrown error here would pre-empt.
 */
async function repointResultConnection(
  resultRecordId: string,
  connectionId: string,
): Promise<void> {
  try {
    const current = await prisma.postJobResult.findUnique({
      where: { id: resultRecordId },
      select: { socialConnectionId: true },
    });
    if (current?.socialConnectionId === connectionId) return;
    await prisma.postJobResult.updateMany({
      where: { id: resultRecordId, status: "pending" },
      data: { socialConnectionId: connectionId },
    });
  } catch (error) {
    logger.warn("[Inngest] Could not repoint a result at the current connection", {
      resultRecordId,
      connectionId,
      error,
    });
  }
}

/**
 * Touch the job's `updatedAt`, the heartbeat the 2 h reconciler and the 6 h stale
 * sweep judge liveness by. Bookkeeping only: a failure is logged and swallowed,
 * and the claim that follows would fail the same way anyway.
 */
async function refreshJobHeartbeat(postJobId: string): Promise<void> {
  try {
    await prisma.postJob.updateMany({
      where: { id: postJobId },
      data: { updatedAt: new Date() },
    });
  } catch (error) {
    logger.warn("[Inngest] Could not refresh the job heartbeat before a resumed step", {
      postJobId,
      error,
    });
  }
}

/**
 * Red team follow-up 2026-12-24: the setup step reads the pause once and Inngest
 * memoizes it, so a post waiting out a platform limit (up to 26 h), or between
 * two steps of a large upload, still went out after its workspace was paused or
 * its plan ended. A step that re-runs a platform reads it again here; returns
 * what to fail the result with, or null to go on. Read before the claim: a
 * failed read throws with no claim left behind, so the step just runs again.
 *
 * Every client commits inside one step, so a waiting result has posted nothing.
 * The one exception is a YouTube session that holds every byte with no answer
 * yet: that video may exist, so its step goes on and records what YouTube says.
 */
async function blockedSinceSetup(
  resultRecordId: string,
  runId: string,
  workspaceId: string,
  platform: Platform,
): Promise<PendingResultFailure | null> {
  const row = await prisma.workspace.findUnique({
    where: { id: workspaceId },
    select: { pausedAt: true, pausedReason: true, ...billingFieldsSelect() },
  });
  const block = row && workspaceBlock(await withOperatorOwnership(workspaceId, row));
  if (!block) return null;

  if (platform === "youtube") {
    const saved = await createUploadStateStore({ resultId: resultRecordId, runId, platform }).load<
      { totalBytes?: number; confirmedBytes?: number },
      unknown
    >(YOUTUBE_UPLOAD_STATE_KIND);
    const { totalBytes, confirmedBytes } = saved?.data ?? {};
    if (totalBytes !== undefined && confirmedBytes !== undefined && confirmedBytes >= totalBytes) return null;
  }
  return blockedResultFailure(block.code);
}

/**
 * Claim the platform step's result before anything touches the platform
 * (2026-11-01 scale audit, jobs H6). Run at the start of every
 * `publish-to-<platform>` and `retry-<platform>` step; returns null when this
 * run now holds the claim and may publish, else the step's final output — no
 * platform call is ever made after a non-null return.
 *
 * - `not_pending` / `held_by_other_run` -> `skipped`, nothing written. Ruling
 *   R8a (retry): an overlapping run may have finalized the result since, or an
 *   onFailure handler failed it (and the user may already have retried it
 *   again). Final review M2 (publish): `inngest.send` can throw AFTER Inngest
 *   accepted the event (e.g. a response timeout) — the route then fails the
 *   results (DISPATCH_FAILED) and answers 503, yet this run still starts. H6:
 *   two runs of one job (a duplicate event, a retry overlapping a late
 *   original) race for the same result; only the first claimant publishes.
 *   Publishing in any of these cases would overwrite `failed` with `success`
 *   or post twice.
 * - `held_by_this_run` -> this run claimed the result in an earlier attempt of
 *   the step that never recorded an outcome (the invocation died mid-call). The
 *   platform may already have the post, so it is NOT called again: the result
 *   is failed PUBLISH_UNCONFIRMED instead (Task 2's step retries rely on this).
 *
 * `attempt` > 0 is a step that follows a rate-limit wait (platformSteps.ts): the
 * result is `pending`, unclaimed and carries `deferredUntil`, and claiming it
 * ends the deferral. That wait can be most of a day, long enough for the job's
 * heartbeat (`PostJob.updatedAt`) to be older than the sweeps' windows, so the
 * heartbeat is refreshed BEFORE the claim: while the result is still deferred
 * the sweeps skip the job, and from the claim on they see a fresh heartbeat.
 *
 * `continuation` > 0 (2026-11-02 scale audit, jobs, chunked uploads) is a step
 * that resumes a large upload (`<stepId>-c<n>`). It claims exactly like attempt 0:
 * the previous step released its claim when it continued, so the result is
 * `pending` and unclaimed, and a claim this run still holds can only be a dead
 * earlier try of THIS step - `held_by_this_run`, so PUBLISH_UNCONFIRMED, as above.
 * It refreshes the heartbeat first for the same reason as a rate-limit wait.
 *
 * Either kind of re-run also reads the workspace's pause and plan again
 * (blockedSinceSetup) and, when blocked, fails the result it claimed.
 */
async function claimOrSkip(
  resultRecordId: string,
  runId: string,
  context: {
    step: "publish" | "retry";
    postJobId: string;
    workspaceId: string;
    platform: Platform;
    attempt: number;
    continuation: number;
  },
): Promise<PlatformStepOutcome | null> {
  let blocked: PendingResultFailure | null = null;
  if (context.attempt > 0 || context.continuation > 0) {
    await refreshJobHeartbeat(context.postJobId);
    blocked = await blockedSinceSetup(resultRecordId, runId, context.workspaceId, context.platform);
  }

  const outcome = await claimResult(resultRecordId, runId);
  if (outcome === "claimed") {
    if (!blocked) return null;
    await finalizeClaimedResult(resultRecordId, runId, { status: "failed", ...blocked });
    return { platform: context.platform, status: "failed", error: blocked.errorMessage };
  }

  const label = context.step === "retry" ? "Retry" : "Publish";
  if (outcome === "held_by_this_run") {
    logger.warn(`[Inngest] ${label} step found its own earlier claim; recording the result as unconfirmed`, {
      postJobId: context.postJobId,
      platform: context.platform,
      resultRecordId,
      runId,
    });
    await finalizeClaimedResult(resultRecordId, runId, {
      status: "failed",
      errorCode: PUBLISH_UNCONFIRMED_CODE,
      errorMessage: PUBLISH_UNCONFIRMED_MESSAGE,
    });
    return { platform: context.platform, status: "failed", error: "Publish unconfirmed" };
  }

  logger.warn(`[Inngest] ${label} step skipped: result is not claimable`, {
    postJobId: context.postJobId,
    platform: context.platform,
    resultRecordId,
    outcome,
  });
  return { platform: context.platform, status: "skipped" };
}

/**
 * A platform said it is rate-limiting this post (2026-11-01 scale audit,
 * platform limits). Decide whether to wait or to give up, and record either:
 *
 * - wait: release the claim with `deferredUntil` (resultClaim.ts) and report
 *   `deferred`; the run sleeps and calls this platform's step again
 *   (platformSteps.ts). The result stays `pending`.
 * - give up (retries spent, or the platform wants more than 26 h): finalize it
 *   failed with a message that tells the user to retry later.
 * - the claim is gone (someone failed or finished the result meanwhile): nothing
 *   to wait for, report `skipped`.
 *
 * A `youtube_quota` error that came from Google itself (not from our own counter,
 * which is already spent) trips the day's counter, so the other jobs defer to the
 * reset instead of each spending an upload that Google refuses.
 *
 * Ruling R23: Google's quota resets at midnight Pacific, but its clock may lag
 * ours. A `youtube_quota` refusal (Google's 403 or our own counter) in the first
 * `PACIFIC_RESET_GRACE_MS` of the Pacific day is that lag, not a spent budget:
 * it must NOT trip the new day's counter (which would block every workspace for
 * a day), and the wait is only until today's midnight plus the grace, not
 * tomorrow's (resolveDeferral still applies its 30 s minimum).
 */
async function deferRateLimitedResult(args: {
  error: RateLimitedError;
  attempt: number;
  platform: Platform;
  resultRecordId: string;
  runId: string;
  /** The refusal came from our own YouTube counter, not from Google. */
  fromOurBudget: boolean;
}): Promise<PlatformStepOutcome> {
  const { error, attempt, platform, resultRecordId, runId, fromOurBudget } = args;

  const now = Date.now();
  let limited = error;
  if (error.kind === "youtube_quota") {
    const lagEndsAt = currentPacificMidnight(new Date(now)).getTime() + PACIFIC_RESET_GRACE_MS;
    if (now < lagEndsAt) {
      limited = rateLimitedError(error.platform, error.kind, lagEndsAt);
    } else if (!fromOurBudget) {
      try {
        await exhaustYouTubeUploadBudget();
      } catch (exhaustError) {
        // An optimization only: Google's own refusal still applies without it.
        logger.warn("[Inngest] Could not mark the YouTube upload budget as used up", {
          error: exhaustError,
        });
      }
    }
  }

  const decision = resolveDeferral(limited, attempt, now);

  if ("giveUp" in decision) {
    const failure = giveUpFailure(platform, error.kind);
    logger.warn(`[Inngest] ${platform} kept rate-limiting; giving up`, {
      platform,
      resultRecordId,
      kind: error.kind,
      attempt,
      retryAt: limited.retryAt,
    });
    await finalizeClaimedResult(resultRecordId, runId, { status: "failed", ...failure });
    return { platform, status: "failed", error: failure.errorMessage };
  }

  const until = new Date(decision.retryAt);
  logger.warn(`[Inngest] ${platform} is rate-limiting; deferring`, {
    platform,
    resultRecordId,
    kind: error.kind,
    attempt,
    until: until.toISOString(),
  });
  const released = await releaseClaimForDeferral(resultRecordId, runId, {
    until,
    errorCode: deferralErrorCode(error.kind),
  });
  if (!released) return { platform, status: "skipped" };
  return { platform, status: "deferred", retryAt: until.toISOString() };
}

/**
 * A platform step uploaded part of a large video and has more to do
 * (2026-11-02 scale audit, jobs, chunked uploads). Its client already saved its
 * state (uploadState.ts). Decide whether another step is allowed and record it:
 *
 * - allowed: release the claim in the one write that also bumps the job heartbeat
 *   (resultClaim.ts `releaseClaimForContinuation`) and report `continue`; the run
 *   starts `<stepId>-c<n>` straight away, or sleeps first when the platform asked
 *   to wait. The result stays `pending` and holds no claim in between; no
 *   deferral or error code is recorded, so the Activity card shows no rate-limit
 *   copy.
 * - this was already the last allowed continuation (MAX_CONTINUATIONS_PER_RESULT):
 *   finalize it failed UPLOAD_INCOMPLETE. Nothing was posted: the commit call is
 *   the last thing an upload does and it never crosses a step boundary.
 * - the claim is gone (someone failed or finished the result meanwhile): nothing
 *   to continue, report `skipped`.
 *
 * The step's end time is read here, inside the step, so the memoized outcome
 * decides the order and the sleep on every replay (platformSteps.ts).
 */
async function continueUpload(args: {
  platform: Platform;
  resultRecordId: string;
  runId: string;
  continuation: number;
  resumeAt: number | null;
}): Promise<PlatformStepOutcome> {
  const { platform, resultRecordId, runId, continuation, resumeAt } = args;

  if (continuation >= MAX_CONTINUATIONS_PER_RESULT) {
    logger.warn(`[Inngest] ${platform} upload is still unfinished after ${continuation} continuation steps; failing it`, {
      platform,
      resultRecordId,
      continuation,
    });
    await finalizeClaimedResult(resultRecordId, runId, { status: "failed", ...UPLOAD_INCOMPLETE });
    return { platform, status: "failed", error: UPLOAD_INCOMPLETE.errorMessage };
  }

  const next = resolveContinuation(resumeAt, Date.now());
  const released = await releaseClaimForContinuation(resultRecordId, runId);
  if (!released) return { platform, status: "skipped" };

  logger.info(`[Inngest] ${platform} upload continues in another step`, {
    platform,
    resultRecordId,
    continuation: continuation + 1,
    sleep: next.sleep,
  });
  return { platform, status: "continue", ...next };
}

/**
 * 2026-11-02 scale audit (jobs B3): a platform error can quote a capability URL (a
 * fetch error names the URL it failed on, an upstream message can echo one), and an
 * error's message reaches the result row, the log and the step output. Every
 * http(s) URL is replaced up to the next space.
 */
const URL_IN_TEXT = /https?:\/\/\S+/gi;

function scrubUrls(text: string): string {
  return text.replace(URL_IN_TEXT, "[url]");
}

/**
 * A copy of `err` for the log with URLs scrubbed from its message and stack, and
 * only its `code` and `status` kept. It stays an Error so the logger still hands
 * Sentry a real exception to group on.
 */
function scrubbedError(err: Error & { code?: string; status?: unknown }): Error {
  const copy = Object.assign(new Error(scrubUrls(err.message ?? "")), {
    code: err.code,
    status: err.status,
  });
  copy.name = err.name;
  copy.stack = err.stack === undefined ? undefined : scrubUrls(err.stack);
  return copy;
}

// Helper to publish to a single platform. Loads the connection fresh so tokens
// are never serialized through step.run() memoization. The caller has already
// claimed the result for `runId` (claimOrSkip); every result write here is made
// under that claim (finalizeClaimedResult), which also bumps the job heartbeat.
// A rate limit or quota refusal is not a failure: it defers the result
// (deferRateLimitedResult) and the run waits and calls this again with the next
// `attempt`. A large upload that does not fit one step continues
// (continueUpload) and the run calls this again with the next `continuation`.
async function publishToPlatform({
  connectionRef,
  mediaItem,
  mediaItems,
  caption,
  baseCaption,
  userId,
  resultRecordId,
  runId,
  attempt,
  continuation,
  tiktokMetadata,
  youtubeMetadata,
  googleMetadata,
  instagramMetadata,
  facebookMetadata,
  cover,
}: PublishToPlatformArgs): Promise<PlatformStepOutcome> {
  // ONE deadline for this step, stamped before anything else and shared by
  // every in-step retry: the platform work must end inside Vercel's 300s
  // per-invocation cap with time left to record the result (publishBudget.ts).
  const deadline = publishDeadline();
  const client = getPlatformClient(connectionRef.platform);
  // Where a chunked upload keeps its progress between steps (uploadState.ts):
  // always handed to the client, built for THIS result, run and platform, so every
  // step of an upload (-c<n>, -rl<n>) sees the same state and a retry run does not.
  const uploadState = createUploadStateStore({
    resultId: resultRecordId,
    runId,
    platform: connectionRef.platform,
  });

  if (!client) {
    await finalizeClaimedResult(resultRecordId, runId, {
      status: "failed",
      errorCode: "CLIENT_NOT_FOUND",
      errorMessage: "No client configured for this platform.",
    });
    return { platform: connectionRef.platform, status: "failed", error: "No client" };
  }

  // A post without a file (2026-11-10) goes only to a client that publishes text
  // alone. The route refuses any other target; this keeps the job safe anyway,
  // failing this platform only.
  if (mediaItem === null && !client.publishText) {
    const errorMessage = needsMediaMessage([connectionRef.platform]);
    await finalizeClaimedResult(resultRecordId, runId, {
      status: "failed",
      errorCode: "PLATFORM_NEEDS_MEDIA",
      errorMessage,
    });
    return { platform: connectionRef.platform, status: "failed", error: errorMessage };
  }

  // Only the platform call (and the failures that happen before it) live in the
  // try below. Once `publishVideo` returned, the post is live: recording it is
  // done AFTER the try/catch, so a database error on that write propagates
  // instead of being caught and written down as a retryable failure (which would
  // let a retry post twice). The run then fails and onFailure marks the claimed
  // row PUBLISH_UNCONFIRMED; with Task 2's step retries the retried step finds
  // its own claim and does the same (2026-11-01 scale audit, jobs H6).
  let publishResult: PublishResult;
  // Set when the refusal below is our own YouTube counter's, not Google's.
  let refusedByOurBudget = false;
  // R5-security M1 (review): who and which X account an X post publishes from,
  // recorded with its success so it keeps counting whatever happens to the
  // connection or the workspace afterwards.
  let xUsage: XPostUsage | undefined;
  try {
    // Reload inside the step so tokens stay in-process only (db.ts opens seals).
    const connection = await prisma.socialConnection.findUnique({
      where: { id: connectionRef.id },
    });
    if (!connection) {
      await finalizeClaimedResult(resultRecordId, runId, {
        status: "failed",
        ...connectionGoneFailure(connectionRef.platform),
      });
      return {
        platform: connectionRef.platform,
        status: "failed",
        error: "Connection gone",
      };
    }
    if (connection.needsReconnect) {
      await finalizeClaimedResult(resultRecordId, runId, {
        status: "failed",
        errorCode: "RECONNECT_REQUIRED",
        errorMessage: "This platform needs to be reconnected in Settings before publishing.",
      });
      return {
        platform: connectionRef.platform,
        status: "failed",
        error: "Reconnect required",
      };
    }

    // Usage limits (2026-11-10): X posts are paid per post, so each workspace has
    // a monthly budget. Checked after the claim and before the X client, inside
    // this step (a repeat only re-reads a count; the owners' email is once per
    // month). Only X's result fails; the post's other platforms carry on. An
    // upload this run already began (saved chunked state, xClient.ts) is never
    // refused: its continuation steps finish the post the first step admitted.
    // Only a video can have one (the client saves state for videos alone, by the
    // same mimeType test), so a photo costs no extra read.
    const xUploadBegun =
      connection.platform === "x" &&
      mediaItem?.mimeType?.startsWith("video/") === true &&
      (await uploadState.load(X_UPLOAD_STATE_KIND)) !== null;
    if (connection.platform === "x") {
      xUsage = { userId, workspaceId: connection.workspaceId, accountId: connection.accountIdentifier || null };
    }
    if (connection.platform === "x" && !xUploadBegun) {
      const refusal = await checkXMonthlyLimit(connection.workspaceId);
      if (refusal) {
        await finalizeClaimedResult(resultRecordId, runId, {
          status: "failed",
          errorCode: refusal.errorCode,
          errorMessage: refusal.errorMessage,
        });
        // After the result is recorded; bounded and never throws.
        await refusal.notifyOwners();
        return { platform: connectionRef.platform, status: "failed", error: refusal.errorMessage };
      }
    }

    logger.info(`[Inngest] Publishing to ${connection.platform}...`, {
      platform: connection.platform,
      resultRecordId,
    });
    // step.run() serializes Dates to strings on mediaItem; platform clients only
    // read fields present on both shapes (and nothing reads `user` beyond `id`).
    const publishContext: PublishContext = {
      user: { id: userId } as unknown as User,
      socialConnection: connection,
      mediaItem: mediaItem as unknown as MediaItem,
      mediaItems: mediaItems as unknown as MediaItem[],
      caption,
      baseCaption,
      deadline,
      uploadState,
      continuation,
    };

    // Add TikTok metadata if publishing to TikTok
    if (connection.platform === "tiktok" && tiktokMetadata) {
      publishContext.tiktokMetadata = tiktokMetadata;
    }

    // Add YouTube metadata if publishing to YouTube
    if (connection.platform === "youtube" && youtubeMetadata) {
      publishContext.youtubeMetadata = youtubeMetadata;
    }

    // Google post options (2026-11-10). Absent: the client applies the
    // workspace's default button.
    if (connection.platform === "google_business_profile" && googleMetadata) {
      publishContext.googleBusinessProfileMetadata = googleMetadata;
    }

    // Feed or Story (2026-11-10). Absent: feed.
    if (connection.platform === "instagram" && instagramMetadata) {
      publishContext.instagramMetadata = instagramMetadata;
    }
    if (connection.platform === "facebook_page" && facebookMetadata) {
      publishContext.facebookMetadata = facebookMetadata;
    }
    if (cover && COVER_PLATFORMS.has(connection.platform)) {
      publishContext.cover = cover;
    }

    // YouTube's `videos.insert` has its own daily budget (100 a day by default,
    // resetting at midnight Pacific; youtubeQuota.ts). Spend ONE slot per upload
    // SESSION, after the claim and the connection checks, so a result that never
    // reaches YouTube costs none, and OUTSIDE withTransientRetries below, so an
    // in-step retry never spends a second. With none left the API is not called:
    // the result waits for the reset (plus its grace), as a daily limit.
    //
    // 2026-11-02 scale audit (jobs, chunked uploads): a session spans several
    // steps. Only the step that starts it spends a slot; a continuation (-c<n>) and
    // a rate-limit retry (-rl<n>) of a session this run already saved, sealed, spend
    // nothing. Without a sealed session for this run - the first step, a retry run,
    // a state that was lost, or the tombstone an expired session leaves (the restart
    // count, no secret: youtubeClient.ts) - the client starts a new session, which
    // costs a slot.
    if (connection.platform === "youtube") {
      const session = await uploadState.load<unknown, unknown>(YOUTUBE_UPLOAD_STATE_KIND);
      if (session === null || session.secret === undefined) {
        // Usage limits (2026-11-10): the workspace's own share of the app-wide
        // budget, checked first so a refused upload spends no app-wide slot. A
        // plain failure, not a deferral: retrying waits for the user.
        const refusal = await checkYoutubeDailyLimit(connection.workspaceId);
        if (refusal) {
          await finalizeClaimedResult(resultRecordId, runId, {
            status: "failed",
            errorCode: refusal.errorCode,
            errorMessage: refusal.errorMessage,
          });
          // After the result is recorded; bounded and never throws.
          await refusal.notifyOwners();
          return { platform: connectionRef.platform, status: "failed", error: refusal.errorMessage };
        }
        const slot = await consumeYouTubeUploadSlot();
        if (!slot.allowed) {
          refusedByOurBudget = true;
          throw rateLimitedError(
            "youtube",
            "youtube_quota",
            slot.resetAt.getTime() + PACIFIC_RESET_GRACE_MS,
          );
        }
      }
    }

    // Bounded in-step retry for provably-uncommitted transient failures
    // (429/5xx, network errors that never connected). See transientRetry.ts
    // for why timeouts, mid-request connection drops and 4xx are deliberately
    // excluded. The publish functions now carry `retries: 3` (jobs M4), but a
    // retried platform step never calls the platform again: it finds its own
    // claim and records PUBLISH_UNCONFIRMED (claimOrSkip), so Inngest's retries
    // cannot double-post. Covers the user-triggered retry flow too — it also
    // funnels through publishToPlatform. A retry only starts while enough of
    // the step's budget is left (see MIN_RETRY_WINDOW_MS).
    publishResult = await withTransientRetries(
      () =>
        mediaItem === null && client.publishText
          ? client.publishText(textContextOf(publishContext))
          : client.publishVideo(publishContext),
      { deadline },
    );
  } catch (error: unknown) {
    if (isRateLimitedError(error)) {
      return deferRateLimitedResult({
        error,
        attempt,
        platform: connectionRef.platform,
        resultRecordId,
        runId,
        fromOurBudget: refusedByOurBudget,
      });
    }
    const err = error as Error & { code?: string };
    const message = scrubUrls(err.message ?? "");
    logger.error(`[Inngest] Platform ${connectionRef.platform} failed to publish`, {
      platform: connectionRef.platform,
      resultRecordId,
      code: err.code,
      error: scrubbedError(err),
    });
    // F1 L7: the user reads the client's own sentence, or the platform's plain one;
    // status lines, database and network text stay in the log above.
    const errorMessage = publishErrorMessage(connectionRef.platform, {
      message,
      code: err.code,
      status: (err as { status?: unknown }).status,
      connectionNeedsReconnect: await refreshRefusedForGood(err.code, connectionRef.id),
      // R100-I: a refresher's OAuth code, so our own app's refused credentials read as ours.
      oauthError: (err as { oauthError?: unknown }).oauthError,
    });
    await finalizeClaimedResult(resultRecordId, runId, {
      status: "failed",
      errorCode: err.code ?? "PUBLISH_FAILED",
      errorMessage,
    });
    // R82-OP: the platform refused the way we call it (a retired endpoint or
    // API version): only the operator can fix that. Platform, code and status.
    if (errorMessage === platformApiRefusedMessage(connectionRef.platform)) {
      await notifyOperator("platform-api", `${platformLabel(connectionRef.platform)} refused the way Vibe Socials calls it`, [
        `Platform: ${connectionRef.platform}, code ${err.code ?? "PUBLISH_FAILED"}, status ${errorHttpStatus({ message, status: (err as { status?: unknown }).status }) ?? "unknown"}`,
        "A retired endpoint or API version: check the platform's changelog and the client in src/server/platforms. Customers read that it is on our side.",
      ]);
    }
    return { platform: connectionRef.platform, status: "failed", error: message };
  }

  // A client that returns a post id has made its commit call: the post is live. A
  // `continuation` next to it is a client bug, and acting on it would run the
  // platform again (a second post), so the post id wins and the result is recorded
  // as the success it is.
  const postIsLive = typeof publishResult.externalPostId === "string" && publishResult.externalPostId !== "";
  if (publishResult.continuation && postIsLive) {
    logger.error(
      `[Inngest] ${connectionRef.platform} returned a continuation together with a post id; recording the post as published`,
      {
        platform: connectionRef.platform,
        resultRecordId,
        externalPostId: publishResult.externalPostId,
      },
    );
  }

  // The client made progress and has more to upload: it saved its state, so hand
  // the claim back and let the run call it again. Not a post: nothing is recorded
  // as published, and the commit call has not been made.
  if (publishResult.continuation && !postIsLive) {
    return continueUpload({
      platform: connectionRef.platform,
      resultRecordId,
      runId,
      continuation,
      resumeAt: publishResult.continuation.resumeAt,
    });
  }

  logger.info(`[Inngest] ${connectionRef.platform} success`, {
    platform: connectionRef.platform,
    externalPostId: publishResult.externalPostId,
  });
  await finalizeClaimedResult(resultRecordId, runId, {
    status: "success",
    externalPostId: publishResult.externalPostId ?? null,
    // Written only when the client returned a link (Instagram), so every other
    // success writes exactly what it did before.
    ...(publishResult.externalPostUrl ? { externalPostUrl: publishResult.externalPostUrl } : {}),
    // V1: only a client that has something to say (a refused cover) writes one.
    ...(publishResult.note ? { note: publishResult.note } : {}),
  }, xUsage);
  return { platform: connectionRef.platform, status: "success" };
}

/**
 * Second review, item 2: for a token refresh failure, whether the refresher
 * flagged the connection needsReconnect, which it does only for a refusal for
 * good (connectionHealth.ts isTerminalRefreshFailure). Undefined for any other
 * error, or when the read fails (publishErrorMessage then judges by status).
 */
async function refreshRefusedForGood(code: string | undefined, connectionId: string): Promise<boolean | undefined> {
  if (!code?.endsWith("_TOKEN_REFRESH_FAILED")) return undefined;
  try {
    const row = await prisma.socialConnection.findUnique({
      where: { id: connectionId },
      select: { needsReconnect: true },
    });
    return row ? row.needsReconnect : undefined;
  } catch {
    return undefined;
  }
}

/** `{ cover }` for a job row that has one, else nothing (so the step output stays as it was). */
function withCover(job: { coverTimeMs?: number | null; coverImageUrl?: string | null }): { cover?: PostCover } {
  const cover = coverFromJob(job);
  return cover ? { cover } : {};
}

/** A post's publish context without the file fields, for `publishText`. */
function textContextOf(ctx: PublishContext): TextPublishContext {
  const textContext: Partial<PublishContext> = { ...ctx };
  delete textContext.mediaItem;
  delete textContext.mediaItems;
  return textContext as TextPublishContext;
}

/**
 * Is this the job's final word? The finalize recompute yields `in_progress`
 * while any result is still `pending` (a platform waiting out a rate limit), and
 * `completed` / `failed` once none is. Only those two are worth an outcome email.
 */
function isTerminalOutcome(status: string): boolean {
  return status === "completed" || status === "failed";
}

/** Recorded on every result a dead publish/retry run left `pending` (Task 4 item 7). */
export const PUBLISH_INTERRUPTED = {
  errorCode: "PUBLISH_INTERRUPTED",
  errorMessage: "Publishing was interrupted. Please retry.",
} as const satisfies PendingResultFailure;

/** Recorded on the re-queued results of a retry whose media was removed meanwhile. */
const MEDIA_UNAVAILABLE = {
  errorCode: "MEDIA_UNAVAILABLE",
  errorMessage: "The media for this post is no longer available. Recreate the post.",
} as const satisfies PendingResultFailure;

/** Recorded on a several-photo post's results when one of its photos is gone (07a). */
const PHOTO_UNAVAILABLE = {
  errorCode: "MEDIA_UNAVAILABLE",
  errorMessage: POST_PHOTO_UNAVAILABLE_MESSAGE,
} as const satisfies PendingResultFailure;

/**
 * The photos of a post that has PostJobMedia rows, in order, or null when one
 * of them is missing or soft-deleted. Only called for a post with rows: a
 * single-media post keeps today's lookup and checks exactly.
 */
async function loadAvailablePhotos(postJobId: string): Promise<MediaItem[] | null> {
  try {
    const photos = await loadPostMediaItems(postJobId);
    return photos.some((photo) => photo.deletedAt !== null) ? null : photos;
  } catch (error) {
    if (error instanceof PostMediaUnavailableError) return null;
    throw error;
  }
}

/**
 * The post's media for a fetch step's output (07a), without the caption fields:
 * captions come from the post, and no platform client reads them from this
 * list, so ten photos do not store a long caption ten more times. The step's
 * `mediaItem` stays whole: runs saved by the previous code, and that code after
 * a rollback, read it.
 */
/**
 * A job's snapshot without the `location` jobs saved before R21 still hold
 * (publishing-flow L2): nothing reads it, so it never rides a step's output.
 */
function withoutLocation<T extends object>(snapshot: T | null): T | null {
  if (snapshot === null || !("location" in snapshot)) return snapshot;
  const { location: _unread, ...rest } = snapshot as T & { location?: unknown };
  void _unread;
  return rest as T;
}

function mediaItemsForStepOutput(items: MediaItem[]): MediaItem[] {
  return items.map((item) => ({ ...item, baseCaption: "", perPlatformOverrides: null }));
}

/** The parts of Inngest's `inngest/function.failed` payload this handler reads. */
interface PublishRunFailureArgs {
  event: {
    data: {
      function_id?: string;
      run_id?: string;
      /** The ORIGINAL triggering event (`post/publish.requested` / `post/retry.requested`). */
      event: { data?: { postJobId?: unknown; userId?: unknown; platforms?: unknown } };
    };
  };
  error: unknown;
  /** The failure handler's own steps: its notice is memoized per failed run. */
  step: { sendEvent(id: string, payload: { id: string; name: "notification.requested"; data: Record<string, string> }): Promise<unknown> };
}

/**
 * Review 2: a job the failure handler closed is announced like a finished run,
 * so a run whose retries were all killed still emails once. Memoized per failed
 * run (the event id carries its run id), and the email is keyed on the job's
 * publish attempt (postOutcomeEmail.ts), so a notice of the same attempt from
 * any other path dedupes. A job still publishing (another run owns its other
 * platforms) is announced by that run. A failed send is logged only.
 */
async function notifyClosedByFailure(
  args: PublishRunFailureArgs,
  postJobId: string,
  status: string,
): Promise<void> {
  if (!isTerminalOutcome(status)) return;
  const userId = args.event.data.event.data?.userId;
  if (typeof userId !== "string" || userId.length === 0) {
    logger.error("[Inngest] Failed run has no userId; its outcome email is not sent", { postJobId });
    return;
  }
  try {
    await args.step.sendEvent("notify-outcome-after-failure", {
      id: `notify-failed-${postJobId}-${args.event.data.run_id ?? "run"}`,
      name: "notification.requested",
      data: { userId, postJobId },
    });
  } catch (error) {
    logger.error("[Inngest] Announcing a job closed by a failed run failed", { postJobId, error });
  }
}

/** The failed run's postJobId, or null (logged) when its event carries none. */
function failedRunPostJobId({ event, error }: PublishRunFailureArgs): string | null {
  const postJobId = event.data.event.data?.postJobId;
  if (typeof postJobId === "string" && postJobId.length > 0) return postJobId;
  logger.error("[Inngest] Publish run failed without a postJobId; nothing to fail", {
    functionId: event.data.function_id,
    runId: event.data.run_id,
    error,
  });
  return null;
}

/**
 * `onFailure` for publishToAllPlatforms (Task 4 items 7 + 9). When a run dies —
 * a step that exhausted its `retries: 3` (a step killed at Vercel's 300s
 * per-invocation cap, a database error that outlasted the retries, a
 * NonRetriableError from a deterministic setup failure) — Inngest fails it
 * and the platforms not yet attempted stay `pending`: the job looked
 * "publishing" until the 2h stuck reconciler gave up on it. This fails those
 * still-`pending` results with PUBLISH_INTERRUPTED and recomputes the job's
 * status through the shared failPendingPostJobResults helper. A result a
 * platform step had already CLAIMED may be live, so the helper marks it
 * PUBLISH_UNCONFIRMED instead (2026-11-01 scale audit, jobs H6). Results that
 * already finished are untouched (a platform that went live stays live), and
 * every failed one is retryable from the UI.
 */
export async function failInterruptedPublishRun(args: PublishRunFailureArgs): Promise<void> {
  const postJobId = failedRunPostJobId(args);
  if (!postJobId) return;

  const outcome = await failPendingPostJobResults(postJobId, PUBLISH_INTERRUPTED);
  logger.warn("[Inngest] Publish run failed; interrupted results failed", {
    postJobId,
    functionId: args.event.data.function_id,
    runId: args.event.data.run_id,
    ...outcome,
    error: args.error,
  });
  await notifyClosedByFailure(args, postJobId, outcome.status);
}

/**
 * `onFailure` for retryPlatforms (Task 4 fix round 1, ruling R8b). Same
 * cleanup as {@link failInterruptedPublishRun}, but ONLY for the platforms
 * this retry run's own event re-queued (`event.data.platforms`): another run
 * of the same job — the original publish or another retry — may still own the
 * job's other pending results, and failing those would invite a second retry
 * of a platform that is still being published. An event without platforms
 * re-queued nothing, so nothing is failed.
 */
export async function failInterruptedRetryRun(args: PublishRunFailureArgs): Promise<void> {
  const postJobId = failedRunPostJobId(args);
  if (!postJobId) return;

  const raw = args.event.data.event.data?.platforms;
  const platforms = Array.isArray(raw)
    ? raw.filter((p): p is Platform => typeof p === "string")
    : [];
  if (platforms.length === 0) {
    logger.error("[Inngest] Retry run failed without platforms; nothing to fail", {
      postJobId,
      functionId: args.event.data.function_id,
      runId: args.event.data.run_id,
      error: args.error,
    });
    return;
  }

  const outcome = await failPendingPostJobResults(postJobId, PUBLISH_INTERRUPTED, { platforms });
  logger.warn("[Inngest] Retry run failed; its interrupted results failed", {
    postJobId,
    platforms,
    functionId: args.event.data.function_id,
    runId: args.event.data.run_id,
    ...outcome,
    error: args.error,
  });
  await notifyClosedByFailure(args, postJobId, outcome.status);
}

/**
 * Flow control + retries (2026-11-01 scale audit, jobs H6 + H1 + M4):
 * - `retries: 3` covers the DB-only steps (`fetch-data`, `finalize-job`: idempotent
 *   reads / a recompute) and the cases an in-step wrapper cannot reach: a
 *   `finalizeClaimedResult` write that fails after the platform accepted the
 *   post, and a step killed at 300 s. Both used to fail the run and mark every
 *   later platform PUBLISH_INTERRUPTED. A retried PLATFORM step meets its own
 *   claim and records PUBLISH_UNCONFIRMED instead of calling the platform again
 *   (claimOrSkip), so the retries cannot double-post. A deterministic failure
 *   ("Missing required data") throws NonRetriableError and is not retried.
 * - `idempotency` keeps one run per postJobId for 24 h, behind the stable
 *   `publish-<postJobId>` event id (posting.ts buildPublishEvent).
 * - `concurrency` is the budget shared with retryPlatforms; `priority` lets a
 *   "Post now" jump up to 10 minutes of scheduled backlog (publishFlowControl.ts).
 */
export const publishToAllPlatforms = inngest.createFunction(
  {
    id: "publish-to-all-platforms",
    name: "Publish to All Platforms",
    retries: 3,
    idempotency: "event.data.postJobId",
    concurrency: publishConcurrency(),
    priority: PUBLISH_PRIORITY,
    onFailure: failInterruptedPublishRun,
  },
  { event: "post/publish.requested" },
  async ({ event, step, runId }) => {
    const {
      postJobId,
      userId,
      mediaItemId,
      baseCaption,
      perPlatformOverrides,
      tiktokMetadata,
      youtubeMetadata,
      googleMetadata,
      instagramMetadata,
      facebookMetadata,
    } = event.data;

    logger.info("[Inngest] Starting background publish job", { postJobId, mediaItemId });

    // Step 1: Fetch all required data. Team Workspaces (Task 5): the job's
    // `workspaceId` is the source of truth for the connection fan-out, so the
    // job row is fetched FIRST (not inside the same Promise.all as the
    // connections query it feeds).
    //
    // SEC: step results are memoized by Inngest — never put OAuth tokens in
    // the return value. Connection refs (id + platform) only; publish steps
    // re-load tokens from the DB.
    const setupData = await step.run("fetch-data", async () => {
      const postJob = await prisma.postJob.findUnique({
        where: { id: postJobId },
        // 07a: whether the post has several photos, in the same query.
        include: { _count: { select: { media: true } } },
      });
      if (!postJob) {
        // Deterministic: the job row is gone, so a retry could not change it.
        throw new NonRetriableError("Missing required data");
      }

      // A post without a file (2026-11-10) has no media to load. Decided by the
      // job row; a post with a file loads its media exactly as before.
      const textPost = postJob.mediaItemId === null;
      const [user, workspaceRow, mediaItem, socialConnections] = await Promise.all([
        prisma.user.findUnique({
          where: { id: userId },
          select: { id: true },
        }),
        prisma.workspace.findUnique({
          where: { id: postJob.workspaceId },
          select: {
            id: true,
            companyWebsite: true,
            defaultHashtags: true,
            trackWebsiteLinks: true,
            websiteLine: true,
            pausedAt: true,
            pausedReason: true,
            // 21a: the plan columns, only with billing on; never memoized either.
            ...billingFieldsSelect(),
          },
        }),
        textPost ? null : prisma.mediaItem.findUnique({ where: { id: mediaItemId } }),
        prisma.socialConnection.findMany({
          where: { workspaceId: postJob.workspaceId },
          select: { id: true, platform: true },
        }),
      ]);

      if (!user || !workspaceRow || (!mediaItem && !textPost)) {
        throw new NonRetriableError("Missing required data");
      }

      // Review round 2, item 1: the retention sweep removed this post's file (an
      // old failed post sent again). Fail the results with the plain sentence and
      // end the run, as for a gone photo below, instead of letting every
      // platform fail on a missing file.
      if (mediaItem && mediaItem.deletedAt !== null) {
        await failPendingPostJobResults(postJobId, MEDIA_UNAVAILABLE);
        throw new NonRetriableError(MEDIA_UNAVAILABLE.errorMessage);
      }

      // Pause (2026-11-10): the pause columns are read here but never memoized,
      // so a workspace that is not paused returns exactly the output it did
      // before. A paused one returns only that, and the run ends below.
      const { status, rest: workspace } = splitWorkspaceStatus(workspaceRow);
      // R93-F: billed by hand (an operator among the owners) is never ended.
      const block = workspaceBlock(await withOperatorOwnership(postJob.workspaceId, status));
      if (block) {
        // 21a: an ended plan says so, so the results get its own sentence.
        return block.code === "PLAN_ENDED" ? { paused: true as const, planEnded: true as const } : { paused: true as const };
      }

      // 07a: a post with several photos publishes all of them or none. A gone
      // photo fails the results here with a sentence that says so (a deterministic
      // failure, like the missing media above), then ends the run; onFailure then
      // finds nothing pending. A single-media post loads nothing more.
      let mediaItems: MediaItem[] = mediaItem ? [mediaItem] : [];
      if (mediaItem && (postJob._count?.media ?? 0) > 0) {
        const photos = await loadAvailablePhotos(postJobId);
        if (!photos) {
          await failPendingPostJobResults(postJobId, PHOTO_UNAVAILABLE);
          throw new NonRetriableError(POST_PHOTO_UNAVAILABLE_MESSAGE);
        }
        mediaItems = photos;
      }

      // 2026-11-02 scale audit (correctness L1): the plan below is built from
      // these rows, not from the connections - a result outlives its connection
      // (Disconnect clears `socialConnectionId`). The connection id is carried so
      // the publish step only repoints a result that does not already point at the
      // connection it publishes through. Ids only: no tokens.
      const resultRecords = await prisma.postJobResult.findMany({
        where: { postJobId },
        select: { id: true, platform: true, socialConnectionId: true },
      });

      // R63 publishing-flow-2 L1: the platforms the post was made for, so the
      // plan tells a skipped connection from a missing row. Only when there is
      // a list, so a post without one memoizes what it did before.
      const targetPlatforms = (postJob.publishMetadata as { targetPlatforms?: Platform[] } | null)?.targetPlatforms;

      return {
        user,
        workspace,
        mediaItem: mediaItem ? mediaItems[0] : null,
        mediaItems: mediaItemsForStepOutput(mediaItems),
        socialConnections: socialConnections as ConnectionRef[],
        resultRecords,
        ...(targetPlatforms?.length ? { targetPlatforms } : {}),
        // V1: only when the post has a cover, so a post without one memoizes what it did before.
        ...withCover(postJob),
      };
    });

    if ("paused" in setupData) {
      // Pause (2026-11-10): publish nothing. Like the no-connections path below,
      // the pending results are failed through the shared helper (a claimed one
      // becomes PUBLISH_UNCONFIRMED) and the job recomputed; no outcome email,
      // so a burst of due posts does not flood the owner. The owner can retry
      // them after a resume; nothing publishes by itself later.
      const planEnded = "planEnded" in setupData;
      await step.run("mark-failed-workspace-paused", async () => {
        await failPendingPostJobResults(postJobId, blockedResultFailure(planEnded ? "PLAN_ENDED" : "WORKSPACE_PAUSED"));
      });
      return { error: planEnded ? "Workspace has no active plan" : "Workspace paused" };
    }

    // A run whose fetch-data output was memoized before 07a has no list.
    const publishMediaItems = setupData.mediaItems ?? [
      { ...setupData.mediaItem, baseCaption: "", perPlatformOverrides: null },
    ];

    if (!setupData.socialConnections.length) {
      // 2026-11-02 scale audit (correctness L1): every connection was removed
      // after dispatch. The job used to be marked `failed` while its results stayed
      // `pending` for good (no sweep looks at a failed job). Fail them too, through
      // the shared helper: unclaimed results get CONNECTION_GONE, one a platform
      // step already claimed becomes PUBLISH_UNCONFIRMED, and the job is recomputed
      // under its row lock (`failed`, also with no results at all). No outcome email,
      // as before.
      await step.run("mark-failed-no-connections", async () => {
        // Each row's platform names its own sentence (R59 publishing-flow L1).
        await failPendingPostJobResults(postJobId, connectionGoneFailure);
      });
      return { error: "No connections" };
    }

    // Team Workspaces (Task 6, controller-added scope): the footer is the
    // WORKSPACE's brand fields (companyWebsite/defaultHashtags — design §2),
    // never the acting user's — a member can publish/retry a teammate's
    // post, and the footer must stay deterministic regardless of who acts.
    // The footer is built per platform (below): with tracking tags on, each
    // platform's website link names that platform (lib/trackingTags.ts); with
    // them off, every platform gets the same text as before.
    const overrides = perPlatformOverrides as Partial<Record<Platform, string>> | null;

    // Process each platform as a separate step (allows longer execution per
    // platform). The steps are planned here and run by runPlatformStepsWithDeferrals
    // (platformSteps.ts): every platform once, in this order, then each one a
    // platform rate-limited again after its wait (2026-11-01 scale audit, platform
    // limits), so a sleeping YouTube never delays LinkedIn.
    //
    // 2026-11-02 scale audit (correctness L1): one step per RESULT row, not per
    // current connection. Disconnect keeps a job's result rows, so a connection
    // removed after dispatch used to leave its result unvisited and `pending` until
    // the sweeps. The order comes from the memoized fetch-data output, so a replay
    // plans the same step ids: results that have a connection first, in the
    // connections' order (as before), then results without one, in result order.
    const plans: PlatformStepPlan[] = [];

    // R63 publishing-flow-2 L1: rows exist only for the post's own platforms, so
    // a connection it skips (an unticked platform, a Story's other platforms,
    // YouTube on a photo) has none and is not an error. No list (none chosen,
    // or a run memoized before the list was) means every connection that takes
    // this kind of post, as the fan-out decides (posting.ts deferredFanOutRows).
    const targetList = "targetPlatforms" in setupData ? setupData.targetPlatforms : undefined;
    const postMedia = setupData.mediaItem as { mimeType?: string } | null;
    const isTarget = (platform: Platform) =>
      targetList?.length
        ? targetList.includes(platform)
        : postMedia
          ? platformAcceptsMedia(platform, postMedia.mimeType)
          : platformAcceptsTextOnly(platform);

    for (const connection of setupData.socialConnections) {
      const resultRecord = setupData.resultRecords.find(r => r.platform === connection.platform);
      if (!resultRecord) {
        if (isTarget(connection.platform)) {
          logger.error("[Inngest] No result record for platform", { postJobId, platform: connection.platform });
        }
        continue;
      }

      const captionOverride = overrides?.[connection.platform] ?? null;
      const caption = buildCaptionWithFooter(
        captionOverride ? captionOverride : baseCaption,
        setupData.workspace,
        connection.platform,
      );

      // Each platform upload is a separate step - this allows checkpointing
      plans.push({
        platform: connection.platform,
        stepId: `publish-to-${connection.platform}`,
        run: async (attempt, continuation) => {
          // Final review M2 + jobs H6: only the run that claims a still-`pending`
          // result publishes it — the route may already have failed it after an
          // ambiguous dispatch error, and a duplicate run may be ahead of us.
          const early = await claimOrSkip(resultRecord.id, runId, {
            step: "publish",
            postJobId,
            workspaceId: setupData.workspace.id,
            platform: connection.platform,
            attempt,
            continuation,
          });
          if (early) return early;

          // The result's connection may have been removed since dispatch and the
          // platform reconnected (Disconnect + connect, or Switch account): it
          // publishes through the workspace's CURRENT connection, so point it
          // there, as a retry does. A result that already points at it needs no
          // write; an output memoized before `socialConnectionId` was selected has
          // no such field, and repointResultConnection then checks the database.
          if (resultRecord.socialConnectionId !== connection.id) {
            await repointResultConnection(resultRecord.id, connection.id);
          }

          return publishToPlatform({
            connectionRef: connection,
            mediaItem: setupData.mediaItem,
            mediaItems: publishMediaItems,
            caption,
            baseCaption,
            userId,
            resultRecordId: resultRecord.id,
            runId,
            attempt,
            continuation,
            tiktokMetadata,
            youtubeMetadata,
            googleMetadata,
            instagramMetadata,
            facebookMetadata,
            cover: setupData.cover,
          });
        },
      });
    }

    // Results whose platform has no connection any more. Each still gets its
    // `publish-to-<platform>` step, which claims the result like any other (so a
    // result that is no longer pending, or that another run holds, is left alone)
    // and fails it CONNECTION_GONE: nothing is published, so no platform is called.
    const plannedPlatforms = new Set<Platform>(
      setupData.socialConnections.map((connection) => connection.platform),
    );
    for (const resultRecord of setupData.resultRecords) {
      // One step per platform: `publish-to-<platform>` must stay a unique id.
      if (plannedPlatforms.has(resultRecord.platform)) continue;
      plannedPlatforms.add(resultRecord.platform);

      plans.push({
        platform: resultRecord.platform,
        stepId: `publish-to-${resultRecord.platform}`,
        run: async (attempt, continuation) => {
          const early = await claimOrSkip(resultRecord.id, runId, {
            step: "publish",
            postJobId,
            workspaceId: setupData.workspace.id,
            platform: resultRecord.platform,
            attempt,
            continuation,
          });
          if (early) return early;

          await finalizeClaimedResult(resultRecord.id, runId, {
            status: "failed",
            ...connectionGoneFailure(resultRecord.platform),
          });
          return { platform: resultRecord.platform, status: "failed", error: "Connection gone" };
        },
      });
    }

    logger.info(`[Inngest] Publishing to ${plans.length} platforms`, {
      postJobId,
      count: plans.length,
    });

    const results = await runPlatformStepsWithDeferrals(step, plans);

    // Final step: Update job status.
    // Roadmap Phase 1: the media blob is intentionally NOT deleted here anymore.
    // It persists so media can be reused/retried and browsed in the library;
    // storage is bounded by the `mediaRetentionSweep` cron instead of a
    // delete-after-every-post. Immediate posting is otherwise unchanged.
    const finalResult = await step.run("finalize-job", async () => {
      // Recompute from the AUTHORITATIVE DB results (not the in-memory `results`
      // subset) via the shared pure rule. For this all-platforms path every
      // platform just ran, so no result is `pending` and the recompute reduces
      // to the original `some(success) ? completed : failed` — behavior-
      // preserving. Reading from the DB keeps it correct if only some platforms
      // had run (the case the retry path relies on) or a step SKIPPED a result
      // something else already settled (M2) — or re-queued: a retry the user
      // started meanwhile leaves it `pending`, which reads `in_progress`.
      // Under the PostJob row lock (jobs H6): a retry run may finalize the same
      // job at the same moment. Idempotent, so Inngest may retry the step.
      const { status, successCount } = await recomputeAndStorePostJobStatus(postJobId);

      // `finalStatus` is the memoized step output of in-flight runs: keep the key.
      return { finalStatus: status, successCount };
    });

    // Roadmap Phase 6 (spec §7.2; review B1): fire-and-forget the best-effort
    // post-outcome email. `step.sendEvent` is memoized (exactly-once per finalize)
    // and only enqueues `notification.requested` — it does NOT await
    // `sendNotification` or email delivery. The try/catch is REQUIRED: once the
    // step's retries are spent, an un-swallowed enqueue transport error would
    // mark a fully-successful publish RUN as Failed (every platform already
    // published and `PostJob.status` is already written) — corrupting the signal
    // used to detect real failures. A notification must never affect posting.
    // Mirrors the try/catch scheduledPostScanner wraps its own sendEvent in.
    // The event id is scoped to this run (2026-11-01 scale audit, jobs H6): a
    // re-executed send of THIS run's notification is deduplicated, while a later
    // retry run of the job (a new outcome) still notifies.
    // Only a TERMINAL outcome is announced (fix round 1, platform limits): a
    // result still waiting out a platform limit leaves the job `in_progress`, and
    // a "YouTube: Pending" email now would be followed by a second one when it
    // settles. The decision reads the memoized finalize output, so it is the same
    // on every replay; the step id is unchanged.
    if (isTerminalOutcome(finalResult.finalStatus)) {
      try {
        await step.sendEvent("notify-outcome", {
          id: `notify-${postJobId}-${runId}`,
          name: "notification.requested",
          data: { userId, postJobId },
        });
      } catch (err) {
        logger.error("[Inngest] Failed to enqueue post-outcome notification (ignored)", { postJobId, error: err });
      }
    }

    logger.info("[Inngest] Job completed", { postJobId, ...finalResult });

    return {
      postJobId,
      status: finalResult.finalStatus,
      results,
    };
  }
);

/**
 * Roadmap Phase 1 — hourly, batched media retention sweep.
 *
 * Because blobs now persist past posting, this cron bounds Blob storage: it
 * finds *posted*, stale media that no active/scheduled job still needs, removes
 * the blob (`del` — skipped when another live MediaItem, in any workspace,
 * references the same URL), and soft-deletes the row (`deletedAt = now`, the
 * row itself is kept for history/captions). Never-posted library uploads are exempt — see
 * `isMediaSweepEligible`. The eligibility rule is re-evaluated against fresh data
 * inside the delete transaction, under a `SELECT ... FOR UPDATE` lock on the
 * MediaItem. Reuse (createPostJobForExistingMedia, posting.ts) takes the same
 * lock before it re-checks the item and creates its job, so the two serialize:
 * whichever locks first wins, and the other sees its result (a deleted item, or
 * a new job that keeps the item).
 *
 * 2026-11-01 scale audit (jobs, media retention): the daily sweep deleted at
 * most 500 items per run while about 10,000 a day become eligible at the
 * reference load, so storage grew without bound. It now runs hourly at :15 and
 * drains the backlog in batches (mediaRetentionBatch.ts):
 *  - `sweep-batch-<i>` is one keyset-paged batch of 200 candidates, resumed from
 *    the previous batch's cursor, with its own 150 s in-step budget. A batch that
 *    comes back short (or empty) ends the run; the loop is capped at 15 batches
 *    (3,000 items an hour, about 72,000 a day, against about 10,000 a day of
 *    inflow). The step id is the loop index, so it is deterministic on replay.
 *  - the per-item transaction (FOR UPDATE, eligibility re-check, deletedAt write,
 *    deleteBlobUnlessShared) is the daily sweep's, unchanged.
 * `singleton: { mode: "skip" }` skips a tick that arrives while the previous run
 * is still draining (https://www.inngest.com/docs/guides/singleton); the next
 * hour's run starts from the beginning of the list and picks up what is left.
 * SEC: step outputs are counts and one (createdAt, id) cursor - never a
 * storageLocation.
 *
 * 2026-11-10: a last step, `drain-pending-blob-deletions`, deletes stored files
 * of deleted workspaces that the deleting request could not finish
 * (pendingBlobDeletion.ts: up to 200 a run, at most 60 s). It is the last step
 * so the existing step ids and their order are unchanged for in-flight runs.
 */
export const mediaRetentionSweep = inngest.createFunction(
  {
    id: "media-retention-sweep",
    name: "Media Retention Sweep",
    singleton: { mode: "skip" },
  },
  { cron: "15 * * * *" },
  async ({ step }) => {
    let after: RetentionCursor | null = null;
    let batches = 0;
    let candidates = 0;
    let swept = 0;
    let skipped = 0;
    let errors = 0;
    let exhausted = false;

    for (let i = 0; i < RETENTION_MAX_BATCHES_PER_RUN; i++) {
      const cursor: RetentionCursor | null = after;
      const batch: RetentionBatchResult = await step.run(`sweep-batch-${i}`, () =>
        sweepExpiredMediaBatch({ after: cursor }),
      );
      batches += 1;
      candidates += batch.candidates;
      swept += batch.swept;
      skipped += batch.skipped;
      errors += batch.errors;

      if (batch.exhausted) {
        exhausted = true;
        break;
      }
      // Not exhausted but no cursor cannot happen (a non-exhausted batch handled
      // at least one row); stop rather than restart from the beginning.
      if (!batch.next) break;
      after = batch.next;
    }

    // Logs its own deleted / kept / left counts. V1 fix round 1: first, old
    // finished posts let go of their video covers (coverBlobs.ts), whose files
    // this same drain then deletes; inside this step, so no execution is added.
    await step.run("drain-pending-blob-deletions", async () => {
      await sweepOldCovers();
      return drainPendingBlobDeletions();
    });

    const summary = { batches, candidates, swept, skipped, errors, exhausted };
    logger.info("[Inngest] Media retention sweep complete", summary);
    return summary;
  },
);

/**
 * Roadmap Phase 3 — retry only the named (previously failed) platforms of an
 * existing PostJob without re-running the platforms that already succeeded.
 *
 * The `POST /api/posts/[postJobId]/retry` endpoint is the ONLY producer of
 * `post/retry.requested`. It has already, atomically and per-platform, flipped
 * each eligible `PostJobResult` from `failed` -> `pending` (the conditional
 * `updateMany` that makes a double-click / concurrent retry safe — posting is
 * NOT idempotent) and set `PostJob.status = in_progress`. This function only
 * re-publishes those platforms and recomputes the job status from ALL results.
 *
 * IDEMPOTENCY: two layers keep a platform from being posted twice.
 * 1. The endpoint's conditional `failed` -> `pending` claim makes a double-click
 *    or a concurrent retry request flip each result once.
 * 2. (Ruling R8a, now the atomic claim of 2026-11-01 scale audit jobs H6) each
 *    `retry-<platform>` step claims its result and publishes only while it is
 *    `pending` and unclaimed: against ANOTHER retry run, against the original
 *    publish run (which may have finalized the result, had an onFailure fail it,
 *    or not reached its own step yet), and against Inngest's own step retries
 *    (`retries: 3`: a retried step meets its own claim and records
 *    PUBLISH_UNCONFIRMED).
 * The old per-`postJobId` concurrency key is gone: the claim replaced it as the
 * double-publish guard, and the PostJob row lock in
 * `recomputeAndStorePostJobStatus` replaced it as the guard against two runs
 * finalizing the job at once. Retry shares the publish function's per-workspace
 * and global concurrency budget (publishFlowControl.ts). It has no function
 * `idempotency`: that would swallow a legitimate second retry of one job; the
 * per-request event id (posting.ts buildRetryEvent) dedupes a re-sent request.
 *
 * Removed connections (2026-11-01 audit): a result outlives its connection
 * (`socialConnectionId` is SET NULL on Disconnect / Switch account). The retry
 * always publishes through the workspace's CURRENT connection for the platform
 * and repoints the result to it; with no connection the result is failed
 * CONNECTION_GONE ("no longer connected. Connect it") instead of throwing.
 *
 * Caption source: unlike the initial publish (which carries caption/overrides
 * in the event payload), a retry re-derives them from the DB — the JOB's own
 * snapshot first (`PostJob.baseCaption` / `perPlatformOverrides`, written for
 * every job since the 2026-11-01 audit), the shared MediaItem only for legacy
 * jobs (`resolvePostCaptionSource`), so a retried reuse never publishes the
 * original upload's caption. Per-post TikTok/YouTube metadata is replayed from
 * the job's `publishMetadata` snapshot; when absent, YouTube falls back to
 * `private` here and TikTok refuses the post (TIKTOK_PRIVACY_REQUIRED: since
 * 2026-11 TikTok's Direct Post rules forbid a default privacy level).
 */
export const retryPlatforms = inngest.createFunction(
  {
    id: "retry-platforms",
    name: "Retry Failed Platforms",
    // DB-only steps are retried; a platform step meets its own claim and
    // records PUBLISH_UNCONFIRMED instead of posting again (jobs H6 + M4).
    retries: 3,
    // Interrupted-run cleanup scoped to THIS run's platforms (Task 4 item 7,
    // ruling R8b) — the original publish run may still own the others.
    onFailure: failInterruptedRetryRun,
    // The SAME env-scoped keys as publishToAllPlatforms: one shared budget.
    concurrency: publishConcurrency(),
  },
  { event: "post/retry.requested" },
  async ({ event, step, runId }) => {
    // `event.data` is untyped (schemaless Inngest client) — assign into typed
    // locals here rather than annotating with `any`.
    const postJobId: string = event.data.postJobId;
    const userId: string = event.data.userId;
    const platforms: Platform[] = event.data.platforms ?? [];

    logger.info("[Inngest] Starting retry job", { postJobId, platforms });

    if (platforms.length === 0) {
      return { postJobId, error: "No platforms to retry" };
    }

    // Fetch everything needed for just the named platforms. Team Workspaces
    // (Task 5): the retry ROUTE already validated the job is in the caller's
    // active workspace and any member (not just the job's creator) may
    // retrieve it (design §1) — this trusted internal step no longer re-gates
    // by `userId` (which is the RETRYING member, not necessarily the job's
    // creator) and instead derives the connection fan-out from the job's own
    // `workspaceId`, mirroring `publishToAllPlatforms` above.
    //
    // SEC: connection list is id+platform only — tokens reloaded in publish step.
    const setupData = await step.run("fetch-retry-data", async () => {
      const postJob = await prisma.postJob.findUnique({
        where: { id: postJobId },
        // 07a: whether the post has several photos, in the same query.
        include: { _count: { select: { media: true } } },
      });
      if (!postJob) {
        return null;
      }

      const [user, workspaceRow, mediaItem, connections, resultRecords] = await Promise.all([
        prisma.user.findUnique({
          where: { id: userId },
          select: { id: true },
        }),
        prisma.workspace.findUnique({
          where: { id: postJob.workspaceId },
          select: {
            id: true,
            companyWebsite: true,
            defaultHashtags: true,
            trackWebsiteLinks: true,
            websiteLine: true,
            pausedAt: true,
            pausedReason: true,
            // 21a: the plan columns, only with billing on; never memoized either.
            ...billingFieldsSelect(),
          },
        }),
        // A post without a file (2026-11-10) has no media to load.
        postJob.mediaItemId === null ? null : prisma.mediaItem.findUnique({ where: { id: postJob.mediaItemId } }),
        // R59 publishing-flow L1: flagged ones too, so publishToPlatform's own
        // checks word each case: a flagged connection is told to reconnect,
        // never that it is no longer connected.
        prisma.socialConnection.findMany({
          where: {
            workspaceId: postJob.workspaceId,
            platform: { in: platforms },
          },
          select: { id: true, platform: true },
        }),
        prisma.postJobResult.findMany({
          where: { postJobId, platform: { in: platforms } },
          select: { id: true, platform: true },
        }),
      ]);

      // Pause (2026-11-10): as in fetch-data, the pause columns are never
      // memoized; a paused workspace's run ends below without retrying anything.
      let workspace: Omit<NonNullable<typeof workspaceRow>, keyof WorkspaceStatusFields> | null = null;
      if (workspaceRow) {
        const { status, rest: footerFields } = splitWorkspaceStatus(workspaceRow);
        // R93-F: billed by hand (an operator among the owners) is never ended.
        const block = workspaceBlock(await withOperatorOwnership(postJob.workspaceId, status));
        if (block) {
          return block.code === "PLAN_ENDED" ? { paused: true as const, planEnded: true as const } : { paused: true as const };
        }
        workspace = footerFields;
      }

      // Privacy snapshot once (not per platform step) for retry replay.
      const publishMetadata = postJob.publishMetadata as {
        tiktok?: TikTokPostMetadata;
        youtube?: YouTubePostMetadata;
        googleBusinessProfile?: GoogleBusinessPostMetadata;
        instagram?: InstagramPostMetadata;
        facebook?: FacebookPostMetadata;
      } | null;

      // 07a: a post with several photos retries all of them or none.
      let mediaItems: MediaItem[] = mediaItem ? [mediaItem] : [];
      let photoUnavailable = false;
      if (mediaItem && (postJob._count?.media ?? 0) > 0) {
        const photos = await loadAvailablePhotos(postJobId);
        if (photos) mediaItems = photos;
        else photoUnavailable = true;
      }

      return {
        user,
        workspace,
        mediaItem,
        mediaItems: mediaItemsForStepOutput(mediaItems),
        photoUnavailable,
        connections: connections as ConnectionRef[],
        resultRecords,
        // R21 publishing-flow L2: an old job's stored location stays out of the
        // step output; nothing reads it.
        publishMetadata: withoutLocation(publishMetadata),
        // V1: only when the post has a cover, as in fetch-data.
        ...withCover(postJob),
        // Job-first caption (the text typed for THIS post), media fallback.
        // A text post's caption is its own snapshot; it has no media fallback.
        captionSource:
          mediaItem || postJob.mediaItemId === null ? resolvePostCaptionSource(postJob, mediaItem) : null,
        // Only on a text post, so a post with a file memoizes what it did before.
        ...(postJob.mediaItemId === null ? { textPost: true as const } : {}),
      };
    });

    if (!setupData) {
      logger.error("[Inngest] Retry job not found", { postJobId });
      return { postJobId, error: "Job not found" };
    }

    if ("paused" in setupData) {
      // Pause (2026-11-10): the retry route refuses a paused workspace, so this
      // is a retry queued just before the pause. Fail only this run's platforms,
      // as fail-media-unavailable does, and send no outcome email.
      const planEnded = "planEnded" in setupData;
      await step.run("mark-failed-workspace-paused", async () => {
        await failPendingPostJobResults(
          postJobId,
          blockedResultFailure(planEnded ? "PLAN_ENDED" : "WORKSPACE_PAUSED"),
          { platforms },
        );
      });
      return { postJobId, error: planEnded ? "Workspace has no active plan" : "Workspace paused" };
    }

    const {
      user,
      workspace,
      mediaItem,
      connections,
      resultRecords,
      publishMetadata,
      captionSource,
    } = setupData;
    // A run whose fetch-retry-data output was memoized before 07a has neither field.
    const photoUnavailable = setupData.photoUnavailable === true;
    const textPost = "textPost" in setupData && setupData.textPost === true;
    const retryMediaItems =
      setupData.mediaItems ??
      (mediaItem ? [{ ...mediaItem, baseCaption: "", perPlatformOverrides: null }] : []);

    // The blob must still exist to re-publish. The endpoint already gates this,
    // but a concurrent retention sweep could have removed it in between — fail
    // the re-queued results deterministically so the job never hangs
    // `in_progress`, then recompute. `workspace` folds into the same
    // defensive check: the job's workspaceId is a NOT NULL FK, so a missing
    // row here means the workspace was deleted concurrently (or DB
    // corruption) — equally "shouldn't happen" as a missing user/mediaItem.
    // 07a: one of several photos gone fails the same way, with its own sentence.
    if (
      !user ||
      !workspace ||
      (!textPost && (!mediaItem || mediaItem.deletedAt !== null)) ||
      !captionSource ||
      photoUnavailable
    ) {
      const failure = photoUnavailable ? PHOTO_UNAVAILABLE : MEDIA_UNAVAILABLE;
      // Through the shared helper (2026-11-01 scale audit, jobs H6): a row
      // another run has CLAIMED (the original publish run, mid-call) may be live,
      // so it is marked PUBLISH_UNCONFIRMED - which that run's confirmed success
      // still overwrites - instead of MEDIA_UNAVAILABLE. The job is recomputed
      // over ALL results exactly as this step used to.
      await step.run("fail-media-unavailable", async () => {
        await failPendingPostJobResults(postJobId, failure, { platforms });
      });
      return { postJobId, error: "Media unavailable" };
    }

    // Team Workspaces (Task 6, controller-added scope): footer source is the
    // JOB's workspace, not the retrying member — same reasoning as
    // publishToAllPlatforms above. `user` is kept (existence-checked above)
    // for `userId`'s continued use below; it no longer feeds the footer. The
    // footer is built per platform, as in publishToAllPlatforms (tracking tags).
    const overrides = captionSource.perPlatformOverrides;

    // Planned here, run by runPlatformStepsWithDeferrals (platformSteps.ts): each
    // platform once, then each one a platform rate-limited again after its wait.
    const plans: PlatformStepPlan[] = [];

    for (const platform of platforms) {
      const resultRecord = resultRecords.find((r) => r.platform === platform);
      if (!resultRecord) {
        // No re-queued result row for this platform — nothing to retry.
        logger.error("[Inngest] No result record to retry", { postJobId, platform });
        continue;
      }

      const connection = connections.find((c) => c.platform === platform);

      plans.push({
        platform,
        stepId: `retry-${platform}`,
        run: async (attempt, continuation): Promise<PlatformStepOutcome> => {
          // Ruling R8a + jobs H6: publish only if this run claims the result the
          // retry route re-queued as `pending`. An overlapping run may have
          // finalized it since, an onFailure handler may have failed it (and the
          // user may already have retried it again), or the original publish run
          // may get to it first — publishing then would post twice.
          const early = await claimOrSkip(resultRecord.id, runId, {
            step: "retry",
            postJobId,
            workspaceId: workspace.id,
            platform,
            attempt,
            continuation,
          });
          if (early) return early;

          if (!connection) {
            // The platform was disconnected since the original post (the result's
            // own `socialConnectionId` is null — SetNull keeps the row when its
            // connection is removed) and the workspace has no connection for it
            // now; there is no token to publish with. R59 publishing-flow L1:
            // CONNECTION_GONE with the Connect sentence, as prepare writes.
            await finalizeClaimedResult(resultRecord.id, runId, {
              status: "failed",
              ...connectionGoneFailure(platform),
            });
            return { platform, status: "failed", error: "No connection" };
          }

          // The result's original connection may have been removed (Disconnect /
          // Switch account -> `socialConnectionId` null) and the platform since
          // reconnected: this retry publishes through the workspace's CURRENT
          // connection, so point the result at it.
          await repointResultConnection(resultRecord.id, connection.id);

          const captionOverride = overrides?.[platform] ?? null;
          const caption = buildCaptionWithFooter(
            captionOverride ? captionOverride : captionSource.baseCaption,
            workspace,
            platform,
          );

          // Replay publishMetadata from the job when present (immediate jobs now
          // snapshot it too). Fallback: YouTube private, so a retry is never MORE
          // public than a missing choice; TikTok has no fallback and refuses the
          // post without the user's own privacy choice (TIKTOK_PRIVACY_REQUIRED).
          const ytMeta =
            publishMetadata?.youtube ??
            (platform === "youtube" ? { privacyStatus: "private" as const } : undefined);
          const ttMeta = publishMetadata?.tiktok;

          return publishToPlatform({
            connectionRef: connection,
            mediaItem,
            mediaItems: retryMediaItems,
            caption,
            baseCaption: captionSource.baseCaption,
            userId,
            resultRecordId: resultRecord.id,
            runId,
            attempt,
            continuation,
            tiktokMetadata: ttMeta,
            youtubeMetadata: ytMeta,
            googleMetadata: publishMetadata?.googleBusinessProfile,
            instagramMetadata: publishMetadata?.instagram,
            facebookMetadata: publishMetadata?.facebook,
            cover: setupData.cover,
          });
        },
      });
    }

    const results = await runPlatformStepsWithDeferrals(step, plans);

    // Recompute PostJob.status from ALL results (the retried platforms plus the
    // ones that already succeeded and were never touched) via the shared rule.
    // Under the PostJob row lock (jobs H6): another retry run, or the original
    // publish run, may finalize the same job at the same moment.
    const finalResult = await step.run("finalize-retry", async () => {
      const { status, successCount } = await recomputeAndStorePostJobStatus(postJobId);

      // `finalStatus` is the memoized step output of in-flight runs: keep the key.
      return { finalStatus: status, successCount };
    });

    // Roadmap Phase 6 (spec §7.2; review B1): same fire-and-forget hook as the
    // initial publish path above — a retry reaching a terminal state is itself a
    // new outcome worth emailing. Same REQUIRED try/catch: once the step's
    // retries are spent, an un-swallowed enqueue error would falsely fail a retry
    // run whose platforms already published. Same run-scoped event id. Same
    // terminal-only gate as the publish path: a retry that finalizes while another
    // platform of the job is still waiting out a limit (the original run asleep)
    // leaves the job `in_progress` and sends nothing; whichever run settles the
    // last result announces the outcome.
    if (isTerminalOutcome(finalResult.finalStatus)) {
      try {
        await step.sendEvent("notify-outcome", {
          id: `notify-${postJobId}-${runId}`,
          name: "notification.requested",
          data: { userId, postJobId },
        });
      } catch (err) {
        logger.error("[Inngest] Failed to enqueue post-outcome notification (ignored)", { postJobId, error: err });
      }
    }

    console.log("[Inngest] Retry job completed", { postJobId, ...finalResult });

    return { postJobId, status: finalResult.finalStatus, results };
  },
);

/**
 * Roadmap Phase 5 — cron due-scanner for scheduled posts (§6.2).
 *
 * Runs every 10 minutes, so a scheduled post goes out up to 10 minutes after
 * its time. Inngest counts one execution per run plus one per step, and its free
 * plan stops every run for the rest of the month at 50,000. Every minute with
 * two steps used 4,320 a day (~134,000 a month) with nobody posting, which would
 * have stopped all publishing mid-month (2026-11-07). Every 5 minutes with one
 * step was 576 of ~820 a day and put November near 47,700 (2026-11-13); every
 * 10 minutes is 288 a day, the owner's choice. Do not run it more often without
 * a paid plan.
 *
 * Atomically claims scheduled jobs whose `scheduledFor` has
 * arrived (`claimDueScheduledJobs`, scheduled → in_progress, up to
 * `DUE_SCAN_BATCH`), then materializes each claimed job's per-platform results
 * from the connections that exist NOW (`prepareDeferredPostJobDispatch` — the
 * review's run-time-result fix, §6.3) and hands off to the SAME
 * `post/publish.requested` / `publishToAllPlatforms` path immediate posts use
 * (which is untouched and stays short-lived / freely deployable — no long
 * `sleepUntil` inside it).
 *
 * 2026-11-01 scale audit (jobs H6): the claimed jobs are processed in chunks of
 * `MATERIALIZE_CHUNK_SIZE` (50), not one at a time. A per-job `materialize-<id>`
 * step plus a per-job `publish-<id>` send made a 500-post burst take many
 * minutes and a full tick 2,002 steps against Inngest's 1,000-step run limit
 * (https://www.inngest.com/docs/usage-limits/inngest). Per chunk `<i>`:
 *  - `materialize-dispatch-batch-<i>` (`materializeAndDispatchChunk`) materializes
 *    the chunk's jobs and sends their publish events with `inngest.send`, in
 *    sub-batches bounded by `MAX_DISPATCH_BYTES`. It is ONE step so the events
 *    (user text nothing caps: a single caption can be megabytes) never become
 *    memoized step output; the step returns only counts and ids. A re-run is safe:
 *    materialize is idempotent (results are created only if none exist yet), each
 *    event has the stable id `publish-<postJobId>`, and `publishToAllPlatforms`
 *    has `idempotency: event.data.postJobId`, so a second send of an event THIS
 *    code sent triggers no run. That dedupe covers only events sent by this code:
 *    events the pre-phase-2 scanner sent carry no id, which is why the release
 *    runbook (docs/STAGING_SETUP.md, "Releasing pipeline changes (Inngest)")
 *    pauses the scanner around deploys.
 *  - the owners of jobs it did not send (nothing connected, or refused by the
 *    day's limits; marked `failed` inside the chunk step) are told from that
 *    same step with `deliverPostOutcomeNotification`, so the user's
 *    `notifyOnPostComplete` preference gates it like every other outcome. No
 *    event and no other run: a post that never runs costs no execution
 *    (R8-security L1), and at most one email per workspace per reason per UTC
 *    day goes out (scannerNotice.ts).
 * That is at most 1 + 20 steps for a full tick of 1000.
 *
 * `singleton: { mode: "skip" }` skips a tick while the previous scan is still
 * running (https://www.inngest.com/docs/guides/singleton). A skipped tick is
 * harmless: the next one claims whatever is due.
 */
export const scheduledPostScanner = inngest.createFunction(
  {
    id: "scheduled-post-scanner",
    name: "Scheduled Post Scanner",
    singleton: { mode: "skip" },
  },
  { cron: "*/10 * * * *" },
  async ({ step }) => {
    // One step, so an idle tick costs 2 executions (the run and this step). The
    // step id and its string[] result are unchanged from the two-step version, so
    // a run that straddles a deploy replays the same memoized claim.
    const claimedIds = await step.run("claim-due-jobs", async () => {
      // Reconcile jobs stuck in_progress after a materialize/dispatch crash
      // (leaves no pending work and never reaches finalize). It runs BEFORE the
      // claim: if the step died after the claim's UPDATE but before returning,
      // the claimed ids would be lost, so the claim must be the step's last act.
      // A reconcile failure is only logged; recovery must never stop publishing,
      // and the next tick tries again.
      try {
        // R5-client-journey L3 review: the jobs it closes are announced like a
        // finished run, so a Feed and Story pair whose run died still gets its email.
        const reconciled = await reconcileStuckInProgressJobs(new Date(), undefined, undefined, {
          notify: (events) => inngest.send(events),
        });
        if (reconciled.reconciled > 0) {
          logger.info("[Inngest] Reconciled stuck in_progress jobs", reconciled);
        }
      } catch (error) {
        logger.error("[Inngest] Reconciling stuck in_progress jobs failed (claiming anyway)", { error });
      }

      // Review 2026-12-25: posts whose hand-over to Inngest failed go again, in
      // this step (no extra execution). A failure is only logged; the next tick
      // tries again until the stuck-job pass above ends the post.
      try {
        const resent = await resendUnsentPublishes(new Date(), { send: (events) => inngest.send(events) });
        if (resent > 0) logger.info("[Inngest] Handed over unsent scheduled posts again", { resent });
      } catch (error) {
        logger.error("[Inngest] Handing over unsent scheduled posts failed (next tick retries)", { error });
      }

      // R82-OP: a post whose slot is more than SEND_GIVE_UP_MS ago is failed, not
      // sent days late after Inngest resumes; before the notify pass below, so
      // its owner is told in this tick. The claim never takes such a post, so a
      // failure here only delays the give-up to the next tick.
      try {
        await giveUpLateScheduledJobs(new Date());
      } catch (error) {
        logger.error("[Inngest] Giving up late scheduled posts failed (next tick retries)", { error });
      }

      // F1 second review: tell the owners of scheduled posts the reconciler gave
      // up on. Its own pass, read from the post rows, so it does not depend on
      // the reconcile above succeeding, and a failed send is retried next tick
      // (event ids dedupe a resend). Inside this step, whose output must stay the
      // claimed ids, and costing no extra step. A failure is only logged.
      try {
        const told = await notifyGivenUpPosts({ send: (events) => inngest.send(events) });
        if (told > 0) logger.info("[Inngest] Told owners about scheduled posts that were not sent", { told });
      } catch (error) {
        logger.error("[Inngest] Telling owners about unsent scheduled posts failed (next tick retries)", { error });
      }

      return claimDueScheduledJobs(new Date());
    });

    let dispatched = 0;
    let failedNoConnections = 0;
    let dispatchErrors = 0;

    const chunkCount = Math.ceil(claimedIds.length / MATERIALIZE_CHUNK_SIZE);
    for (let chunkIndex = 0; chunkIndex < chunkCount; chunkIndex += 1) {
      const chunkIds = claimedIds.slice(
        chunkIndex * MATERIALIZE_CHUNK_SIZE,
        (chunkIndex + 1) * MATERIALIZE_CHUNK_SIZE,
      );

      // Isolate each chunk (review Minor #1): a step that throws even after
      // Inngest exhausts its retries must not abort the whole scan and strand
      // every LATER chunk (already flipped to in_progress, so the next tick —
      // which only re-queries `scheduled` — never re-claims them). Catching the
      // terminal step error here bounds the blast radius to the one failing
      // chunk and lets the rest dispatch.
      let chunk: ChunkDispatchResult;
      try {
        chunk = await step.run(`materialize-dispatch-batch-${chunkIndex}`, async () => {
          // The scanner is not "Post now": the chunk builds its events with
          // `immediate: false`, which keeps the runs at priority 0 behind
          // user-triggered publishes.
          return materializeAndDispatchChunk(chunkIds, {
            send: (events) => inngest.send(events),
          });
        });
      } catch (error) {
        // Per-job materialize errors and rejected sends are caught INSIDE the
        // step, so reaching here means the step itself died (e.g. it timed out
        // or the platform killed it). Which of its jobs were already sent is
        // unknown; they all stay in_progress, and the stuck-job reconciler
        // finalizes any that never got a run. Surfaced loudly for reconciliation
        // rather than silently marked failed, which would mislabel a transient
        // outage.
        logger.error("[Inngest] Scheduled materialize-and-dispatch step failed", {
          chunkIndex,
          jobs: chunkIds.length,
          error,
        });
        dispatchErrors += chunkIds.length;
        continue;
      }

      dispatched += chunk.dispatched;
      // Jobs whose send was rejected, and jobs that threw on every materialize
      // attempt, stay in_progress for the reconciler.
      dispatchErrors += chunk.dispatchErrors + chunk.errorIds.length;
      failedNoConnections += chunk.noConnections.length;
      if (chunk.notFound.length > 0) {
        logger.warn("[Inngest] Claimed scheduled jobs no longer exist", { postJobIds: chunk.notFound });
      }

      // R8-security L1: the owners of the posts it did not send were told
      // from the chunk step itself, so those posts cost no execution here.
    }

    console.log("[Inngest] Scheduled post scan complete", {
      claimed: claimedIds.length,
      dispatched,
      failedNoConnections,
      dispatchErrors,
    });

    return { claimed: claimedIds.length, dispatched, failedNoConnections, dispatchErrors };
  },
);

/**
 * Roadmap Phase 6 — sends the best-effort post-outcome email (spec §7.2).
 *
 * Triggered by `notification.requested`, sent fire-and-forget from the
 * `publishToAllPlatforms` / `retryPlatforms` finalize steps above via
 * `step.sendEvent` — which only enqueues and does NOT await this function.
 * All of its real work is delegated to `deliverPostOutcomeNotification`, which
 * is itself fully env-gated (no-ops with no DB access when `RESEND_API_KEY` is
 * unset) and swallows everything except a RETRYABLE delivery failure or an
 * error before the send (a database that didn't answer). This
 * function's job is the Inngest entry point + step-memoization boundary.
 *
 * 2026-11-01 scale audit (jobs, notifications): a burst of outcome emails used to
 * pass Resend's 10 requests/s team limit and be dropped silently.
 *  - `throttle` caps run STARTS at 8/s (V5; excess runs queue, they are not
 *    dropped), leaving 2/s of the team limit for the auth, approval and reconnect
 *    mail sent outside Inngest (V18).
 *  - A Resend 429 / 5xx / network error now throws inside `deliver-notification`
 *    (a `RetryAfterError` or `EmailRetryableError`, V8), so Inngest retries the
 *    step: `retries: 4` instead of 1.
 *  - Duplicates: the send is the LAST action of the single memoized
 *    `deliver-notification` step, so no later step can re-run it. A retry re-runs
 *    the step only when the send threw (nothing was sent) or its ack was lost, and
 *    Resend's `Idempotency-Key` (kept 24 h, V18) makes the lost-ack case a no-op.
 *    The key names the post and its attempt (`post-outcome/<postJobId>/<attempt>`,
 *    or `post-outcome-pair/...` for a Feed and Story pair's one email; see
 *    postOutcomeEmail.ts), so it is the same on every retry of one attempt, and a
 *    Retry of failed platforms is a new attempt with a new outcome email.
 */
export const sendNotification = inngest.createFunction(
  {
    id: "send-notification",
    name: "Send Post Outcome Notification",
    retries: 4,
    // Resend allows 10 req/s per team (V18); 8/s leaves 2/s for the mail sent outside Inngest.
    throttle: { limit: 8, period: "1s", burst: 1 },
  },
  { event: "notification.requested" },
  async ({ event, step }) => {
    // `event.data` is untyped (schemaless Inngest client) — assign into typed
    // locals here rather than annotating with `any` (mirrors retryPlatforms).
    const userId: string = event.data.userId;
    const postJobId: string = event.data.postJobId;

    // At-least-once: if the email sends but Inngest loses the step ack, the retry
    // re-runs this step, and Resend dedupes the repeat by the outcome's key (the
    // job and its publish attempt, built in deliverPostOutcomeNotification), which
    // also dedupes a second notice of the same attempt sent by another path.
    const delivered = await step.run("deliver-notification", () =>
      deliverPostOutcomeNotification({ userId, postJobId }),
    );

    // R5-client-journey L3 review: half of a Feed and Story pair whose other half
    // is still publishing waits for it (a durable sleep holds no slot), then
    // delivers once more: one email for both if the other half finished, else
    // this half's own. Once only, and only for a pair, so a single post still
    // costs one step.
    if (delivered?.waitUntil) {
      await step.sleepUntil("wait-for-pair", delivered.waitUntil);
      await step.run("deliver-after-pair-wait", () =>
        deliverPostOutcomeNotification({ userId, postJobId, afterPairWait: true }),
      );
    }

    return { postJobId };
  },
);

/**
 * Roadmap Phase 8 — hourly YouTube post-metrics sync (analytics, §7.3).
 *
 * Best-effort, isolated per item, and STRICTLY read-only w.r.t. posting: this
 * cron only reads engagement counts and upserts `PostMetric` rows (plus stamps
 * `PostJobResult.metricsCheckedAt`) - it never touches PostJob/PostJobResult
 * status or re-publishes anything, so it cannot affect posting.
 *
 * 2026-11-01 scale audit (jobs, YouTube metrics): it used to refresh the newest
 * 100 results globally, one `videos.list` call per video, so older videos stopped
 * being refreshed. It now works through the results LEAST RECENTLY CHECKED first
 * (metricsScanner.ts), in pages (youtubeMetricsSync.ts):
 *  - `sync-page-<i>` is one page of up to 200 results, grouped per workspace
 *    connection and fetched 50 ids per call (1 quota unit a call, V9). The step id
 *    is the loop index, so it is deterministic on replay.
 *  - the run has a budget of METRICS_UNITS_PER_RUN (187 units: the 4,500-unit
 *    daily share of the shared 10,000-unit general bucket spread over 24 runs,
 *    R115-Y) and at most 10 pages, and stops for the Pacific day at the share. It ends early on a page that attempted
 *    fewer than a full page (the queue is drained), or on a quota refusal (`stop`), or when the
 *    units are spent. The units left come from the previous pages' step outputs,
 *    so a replay computes the same value.
 *  - R77-Y: the pages read only videos finished in the last 60 days, except on
 *    the run scheduled at METRICS_DAILY_FULL_HOUR_UTC, which reads the older
 *    ones too (oldest-refreshed first), so their stored numbers stay inside
 *    YouTube's 30 days and old monthly reports keep them.
 * `singleton: { mode: "skip" }` skips a tick that arrives while the previous run
 * is still going (https://www.inngest.com/docs/guides/singleton): two overlapping
 * runs would select the same pages and spend the quota twice. A run's work is
 * resumable by design - what a run did not reach is still the stalest next hour.
 *
 * Tokens are refreshed via the shared Google helper under the per-connection lock
 * (writes only accessToken/expiry, never refreshToken); a gone / `needsReconnect`
 * connection is skipped, not hammered. SEC: step outputs are counts only.
 *
 * v1 = YouTube ONLY (see the extension point in youtubeMetricsSync.ts).
 */
export const youtubePostMetricsSync = inngest.createFunction(
  {
    id: "youtube-post-metrics-sync",
    name: "YouTube Post Metrics Sync",
    singleton: { mode: "skip" },
  },
  { cron: "0 * * * *" },
  async ({ event, step }) => {
    // R77-Y: one run a day also reads videos past the 60-day cap. Decided from
    // the cron event's time and passed into every page, so a late, replayed or
    // retried run reads the same set. Without a usable event time, from the
    // run's start, taken once in a step so a replay sees the same instant
    // (never silently hourly forever). The warning is logged in that step too,
    // so a replay, which reuses the step's output, does not log it again.
    let scheduledAt = event.ts;
    if (scheduledAt === undefined || !Number.isFinite(scheduledAt)) {
      scheduledAt = await step.run("metrics-run-started-at", () => {
        const startedAt = Date.now();
        logger.warn("[Inngest] YouTube metrics sync: no event time; deciding the daily run from the run's start", {
          startedAt: new Date(startedAt).toISOString(),
        });
        return startedAt;
      });
    }
    const includeOlder = isDailyFullMetricsRun(scheduledAt);
    let older = 0;
    let unitsLeft = METRICS_UNITS_PER_RUN;
    let pages = 0;
    let attempted = 0;
    let updated = 0;
    let notFound = 0;
    let errors = 0;
    let unitsUsed = 0;
    let stopped = false;

    for (let i = 0; i < METRICS_MAX_PAGES_PER_RUN; i++) {
      const budget = unitsLeft;
      const page: MetricsPageResult = await step.run(`sync-page-${i}`, () =>
        syncYouTubeMetricsPage({ unitsLeft: budget, includeOlder }),
      );
      pages += 1;
      attempted += page.attempted;
      updated += page.updated;
      notFound += page.notFound;
      errors += page.errors;
      unitsUsed += page.unitsUsed;
      unitsLeft -= page.unitsUsed;
      // A step output stored before R77-Y has no `older`.
      older += page.older ?? 0;

      if (page.stop) {
        stopped = true;
        break;
      }
      // A page shorter than METRICS_PAGE_SIZE drained the queue (R77-Y): reading
      // on would cost one more step to find nothing. A page the time budget cut
      // short also ends the run; what it did not reach is the stalest next hour.
      if (page.attempted < METRICS_PAGE_SIZE || unitsLeft <= 0) break;
    }

    // R85: the daily run also reads each channel's title, after the videos and
    // from the units they left (one step a day; youtubeData.ts). It runs even
    // with no units left: an old flagged title is cleared without a call.
    let channelTitles: ChannelTitleResult | null = null;
    if (includeOlder) {
      const budget = stopped ? 0 : Math.max(unitsLeft, 0);
      channelTitles = await step.run("refresh-channel-titles", () => refreshYouTubeChannelTitles({ unitsLeft: budget }));
      unitsUsed += channelTitles.unitsUsed;
    }

    const summary = {
      pages,
      attempted,
      updated,
      notFound,
      errors,
      unitsUsed,
      stopped,
      includeOlder,
      older,
      ...(channelTitles ? { channelTitles } : {}),
    };
    logger.info("[Inngest] YouTube metrics sync complete", summary);
    return summary;
  },
);

/** Stale jobs one sweep run fails; the next hourly run takes the rest. */
const STALE_SWEEP_BATCH = 500;

/**
 * Hourly sweep that gives dispatched PostJobs a terminal state.
 *
 * A job relies on an Inngest event to carry it from `pending`/`in_progress` to
 * `completed`/`failed`. When that event is lost — as it was for ten prod jobs
 * around the January Inngest key rotation — nothing else ever moves the row:
 * `retry` operates on failed PostJobResult rows and an orphan has none (so it
 * 409s), the UI shows it publishing forever, and because those statuses are
 * non-terminal the media retention sweep can never reclaim the blob.
 *
 * Marking them `failed` is the honest terminal state: we did try, and it did
 * not publish. `cancelled` would claim the user stopped it. There is nowhere to
 * record *why* — the per-platform error lives on PostJobResult and an orphan has
 * none — so these surface exactly like the other resultless failures already in
 * prod. Runs at :30 to stay clear of the metrics sync on the hour.
 *
 * Steps: `fail-stale-post-jobs`, then `heal-result-workspace` (2026-11-01 scale
 * audit, db M5): copies the job's workspace onto up to 1,000 results that the
 * previous deployment created without one (resultWorkspaceHeal.ts). The heal is
 * housekeeping, so its error is logged and never fails the sweep.
 */
export const stalePostJobSweep = inngest.createFunction(
  {
    id: "stale-post-job-sweep",
    name: "Stale Post Job Sweep",
    // One sweep at a time (2026-11-01 scale audit, platform limits): a tick that
    // arrives while the previous sweep is still running is skipped, the next
    // hour's catches whatever is left (https://www.inngest.com/docs/guides/singleton).
    singleton: { mode: "skip" },
  },
  { cron: "30 * * * *" },
  async ({ step }) => {
    const summary = await step.run("fail-stale-post-jobs", async () => {
      const now = new Date();
      const cutoff = staleCutoff(now);

      // The eligibility rule is isStalePostJob(); expressed here as the
      // equivalent WHERE, re-checked by each job's conditional write. `updatedAt`
      // (not `createdAt`) is the progress signal — a job still working through
      // its platforms bumps it as each platform finishes (finalizeClaimedResult's
      // heartbeat) and so keeps resetting its clock.
      //
      // A job with a pending result that is waiting out a platform rate limit or
      // quota (`deferredUntil` still ahead, or ended less than 6 h ago) is not
      // stale: its run is asleep, and the wait can be most of a day (2026-11-01
      // scale audit, platform limits; Review Focus 2). The run's claim at wake-up
      // clears `deferredUntil` and refreshes the heartbeat, so a job whose run
      // died stays eligible once the wait is over.
      //
      // F1 H2 follow-up: a job failed here used its media now, so each one is
      // failed by its own conditional write through finishPostJob, which stamps
      // it like every other finalize path. Stale jobs are rare;
      // a backlog larger than one batch is taken by the next hourly run.
      const stale = {
        status: { in: [...STALE_ELIGIBLE_STATUSES] },
        updatedAt: { lt: cutoff },
        results: { none: { status: "pending" as const, deferredUntil: { gte: cutoff } } },
      };
      const candidates = await prisma.postJob.findMany({
        where: stale,
        select: { id: true, userId: true, updatedAt: true },
        orderBy: { updatedAt: "asc" },
        take: STALE_SWEEP_BATCH,
      });
      let count = 0;
      const closed: Array<{ id: string; name: "notification.requested"; data: { userId: string; postJobId: string } }> = [];
      // R111-J: each job's write commits at once, and its notice is only in this
      // step's output. A throw on one job used to fail the step, and its retry no
      // longer found the jobs already failed, so their owners were never told.
      // One job's error is now caught and logged (once per sweep) and the step
      // returns what it closed; a job the throw left open is still stale for the
      // next hourly sweep. No step retry, so no extra executions. After
      // STUCK_PASS_MAX_ERRORS_IN_A_ROW errors in a row (a database that dropped)
      // it stops, so it ends well inside Vercel's 300 s and still announces.
      const brokenIds: string[] = [];
      let firstError: unknown;
      let errorsInARow = 0;
      let lastErrorIndex = -2;
      let left = 0;
      for (const [index, { id, userId, updatedAt }] of candidates.entries()) {
        try {
          // R27 MM4: a job closed with results still pending kept them pending for
          // good (the 2-hour reconciler takes only in_progress jobs, Retry only
          // failed rows). They go through the shared transactional rule instead:
          // unclaimed rows stalled (retryable), claimed ones PUBLISH_UNCONFIRMED
          // (they may be live), the job recomputed and its media stamped in the same
          // transaction. Each row write is conditional on `pending`, so rows the
          // reconciler (or an earlier sweep) already marked are left as they are,
          // and a job nothing was marked for is neither counted nor announced.
          const stillPending = await prisma.postJobResult.findMany({
            where: { postJobId: id, status: "pending" },
            select: { id: true },
            take: 1,
          });
          let failed = 0;
          if (stillPending.length > 0) {
            // R27 MM4 review: re-checked under locks before marking (a run may have
            // woken since the read above): its pending rows, then the job, in a
            // platform step's own lock order (failPendingResultsIfStillStale).
            const marked = await failPendingResultsIfStillStale(id, PUBLISH_STALLED_FAILURE, {
              cutoff,
              job: { status: stale.status, updatedAt: stale.updatedAt },
            });
            failed = marked.marked && marked.failedCount + marked.unconfirmedCount > 0 && marked.status !== "in_progress" ? 1 : 0;
          } else {
            // R111-J: the status and the media stamp commit together, so a stamp
            // that throws leaves the job stale for the next sweep, which fails and
            // announces it, instead of failed and never announced.
            failed = await prisma.$transaction(
              (tx) => finishPostJob(tx, { where: { id, ...stale }, data: { status: "failed" }, now }),
              { maxWait: RECOMPUTE_TX_MAX_WAIT_MS, timeout: RECOMPUTE_TX_TIMEOUT_MS },
            );
          }
          count += failed;
          // The id carries the stale heartbeat: a re-run of this sweep for the same
          // stuck job sends the same id, which Inngest dedupes.
          if (failed === 1) {
            closed.push({
              id: `notify-stale-${id}-${new Date(updatedAt).getTime()}`,
              name: "notification.requested",
              data: { userId, postJobId: id },
            });
          }
        } catch (error) {
          brokenIds.push(id);
          firstError ??= error;
          // A job that succeeded in between (index gap) starts the count again.
          errorsInARow = lastErrorIndex === index - 1 ? errorsInARow + 1 : 1;
          lastErrorIndex = index;
          if (errorsInARow >= STUCK_PASS_MAX_ERRORS_IN_A_ROW) {
            left = candidates.length - index - 1;
            break;
          }
        }
      }

      if (left > 0) {
        logger.error(
          `[StaleSweep] stopped after ${STUCK_PASS_MAX_ERRORS_IN_A_ROW} errors in a row; the jobs left and any still open are tried again by the next sweep`,
          { postJobIds: brokenIds, left, error: firstError },
        );
      } else if (brokenIds.length > 0) {
        logger.error("[StaleSweep] could not finish some stale post jobs; any still open are tried again by the next sweep", {
          postJobIds: brokenIds,
          error: firstError,
        });
      }

      if (count > 0) {
        logger.warn("[StaleSweep] failed stale in-flight post jobs", {
          count,
          cutoff: cutoff.toISOString(),
        });
      }
      return { swept: count, cutoff: cutoff.toISOString(), closed };
    });

    // R5-client-journey L3 review: every path that finishes a job notifies once.
    // Its owner hears the outcome, and the other half of a Feed and Story pair
    // applies the pair rule (postOutcomeEmail.ts). Memoized, so a replay sends
    // nothing twice; a failed send is logged and never fails the sweep.
    // A sweep that began on the previous deployment replays its step output,
    // which has no `closed` list: nothing to announce then.
    const { closed = [], ...swept } = summary as typeof summary & { closed?: typeof summary.closed };
    if (closed.length > 0) {
      try {
        await step.sendEvent("notify-stale-closed", closed);
      } catch (error) {
        logger.error("[StaleSweep] could not announce the jobs it failed", {
          postJobIds: closed.map((event) => event.data.postJobId),
          error,
        });
      }
    }

    const heal = await step.run("heal-result-workspace", async () => {
      try {
        const { healed } = await healResultWorkspaceIds();
        if (healed > 0) {
          logger.info("[StaleSweep] healed results without a workspaceId", { healed });
        }
        return { healed };
      } catch (error) {
        // A failed heal must not fail (or retry) the stale-job sweep; the next
        // hourly run takes the same rows.
        logger.error("[StaleSweep] could not heal PostJobResult.workspaceId", { error });
        return { healed: 0 };
      }
    });

    return { ...swept, healed: heal.healed };
  },
);

/**
 * Daily connection-health sweep (publish-reliability plan, Task 2; fanned out by
 * the 2026-11-01 scale audit, jobs, token refresh).
 *
 * Proactively refreshes every healthy connection whose access token is expired
 * or expiring within 24h (Google: idle for about 7 days - see
 * GOOGLE_IDLE_REFRESH_MS). Two effects: (1) provider refresh-tokens stay alive
 * (Google revokes grants unused for ~6 months - exactly how the prod GBP
 * connection died on 2026-07-26), and (2) a dead grant is discovered TODAY,
 * flips `needsReconnect`, and every workspace OWNER gets ONE reconnect email -
 * instead of the user discovering it when a scheduled post fails.
 *
 * Why a fan-out: the first version loaded every connection and refreshed ~8,600
 * tokens one after another in ONE 300 s step, which never finished. The cron now
 * only PAGES connection ids and sends one `connection/refresh.requested` event
 * per connection to `refresh-connection` (below), which Inngest runs under its
 * own concurrency limits. Steps:
 *  - `start` returns the ISO `now`. Every page's WHERE and the event ids derive
 *    from it, so a page that runs after UTC midnight still dedupes with its
 *    siblings.
 *  - `page-<i>` reads up to HEALTH_SWEEP_PAGE_SIZE due connections
 *    (SWEEP_PAGE_SELECT: id, expiresAt and the workspace's plan columns and
 *    owners; no token column is ever loaded), ordered by id, and splits them
 *    (refreshesInline): paid, grandfathered and operator-owned workspaces' ids
 *    to fan out, free workspaces' ids with their expiry for the inline step
 *    below. Its output holds ids and expiries only. Page N resumes with the
 *    keyset condition `id > <last id of page N-1>` AND the sweep's WHERE - NOT a
 *    Prisma `cursor` + `skip: 1`: a cursor row that stops matching the WHERE (it
 *    was refreshed since the previous page) would make `skip: 1` drop the next
 *    real row, and a deleted cursor row returns an empty page and ends the sweep
 *    early. With `id >` the position is just a value, so rows that change or
 *    disappear between pages cannot lose or skip any other row.
 *  - `fan-out-<i>` sends that page's events. Each event id is
 *    `refresh-<id>-<UTC YYYY-MM-DD>`, so a re-run of the cron the same day
 *    sends nothing twice (event ids are an idempotency key over 24 h, V1).
 * A page shorter than HEALTH_SWEEP_PAGE_SIZE is the last: no further query.
 *  - `refresh-free-connections` (R10, V3), only when a free workspace has a
 *    connection due: at most FREE_INLINE_REFRESH_DAILY_CAP of them,
 *    up to 10 failed ones first in a 40 s share, then the healthy ones
 *    soonest-expiring first, refreshed one after another within
 *    INLINE_REFRESH_BUDGET_MS, each as `refresh-connection` would (same lock,
 *    flag and reconnect email); see refreshConnectionsInline. A fanned-out
 *    refresh costs two executions that no limit counts, so free workspaces
 *    that never post could otherwise spend the plan's budget; this is one.
 *
 * `singleton: { mode: "skip" }` skips a tick that arrives while the previous
 * sweep is still running (https://www.inngest.com/docs/guides/singleton).
 *
 * Email exactly-once: eligibility requires `needsReconnect === false`, so a
 * connection that flips is skipped by every later sweep; a transient failure
 * leaves the flag false, sends nothing, and is simply retried tomorrow. A
 * connection flagged anywhere else (a failed post) gets its email from the last
 * step, `connection-notices`, which also warns before a sign-in that cannot be
 * renewed (LinkedIn) ends (R5-publishing M1, connectionNotices.ts). Cron slot
 * 04:45 UTC - cadence map: media-retention hourly :15, scheduled-scanner every
 * 10 minutes, youtube-metrics hourly :00, stale-post-sweep hourly :30; daily,
 * orphan-blob-sweep 00:01, operator-self-check 07:35, social post numbers
 * 10:45, problems email 12:00, review alerts 13:00, weekly auto-fill 14:00,
 * monthly report 15:00 (days 1-3), billing reminders 16:00; Mondays, the
 * Monday email 13:30.
 *
 * SEC: step outputs are ids, expiries and counts only - never connection rows
 * (tokens) or addresses.
 */
export const connectionHealthSweep = inngest.createFunction(
  {
    id: "connection-health-sweep",
    name: "Connection Health Sweep",
    singleton: { mode: "skip" },
  },
  { cron: "45 4 * * *" },
  async ({ step }) => {
    const startedAt: string = await step.run("start", () => new Date().toISOString());
    const now = new Date(startedAt);
    const day = startedAt.slice(0, 10); // UTC YYYY-MM-DD

    let pages = 0;
    let connections = 0;
    let cursor: string | undefined;
    const freeDue: InlineRefreshCandidate[] = [];

    for (let page = 0; ; page++) {
      const memoized: SweepPageRead | string[] = await step.run(`page-${page}`, async (): Promise<SweepPageRead> => {
        const eligible = proactiveRefreshWhere(now);
        const rows = await prisma.socialConnection.findMany({
          where: cursor ? { AND: [eligible, { id: { gt: cursor } }] } : eligible,
          select: SWEEP_PAGE_SELECT,
          orderBy: { id: "asc" },
          take: HEALTH_SWEEP_PAGE_SIZE,
        });
        const fanOut: string[] = [];
        const inline: InlineRefreshCandidate[] = [];
        for (const row of rows) {
          if (row.expiresAt && refreshesInline(row.workspace, now)) {
            inline.push({
              id: row.id,
              expiresAt: new Date(row.expiresAt).toISOString(),
              failed: row.refreshFailedAt !== null,
              // R11-publishing L2: failed ones take their places oldest failure first.
              ...(row.refreshFailedAt ? { failedAt: new Date(row.refreshFailedAt).toISOString() } : {}),
            });
          } else {
            fanOut.push(row.id);
          }
        }
        return { fanOut, inline, last: rows.at(-1)?.id ?? null, count: rows.length };
      });
      // A sweep that started before R10 (V3) memoized its pages as plain id
      // lists: those are fanned out, as they were then.
      const read: SweepPageRead = Array.isArray(memoized)
        ? { fanOut: memoized, inline: [], last: memoized.at(-1) ?? null, count: memoized.length }
        : memoized;
      pages++;
      freeDue.push(...read.inline);

      if (read.fanOut.length > 0) {
        await step.sendEvent(
          `fan-out-${page}`,
          read.fanOut.map((id) => ({
            id: `refresh-${id}-${day}`,
            name: "connection/refresh.requested" as const,
            data: { socialConnectionId: id },
          })),
        );
        connections += read.fanOut.length;
      }

      if (read.count < HEALTH_SWEEP_PAGE_SIZE || read.last === null) break;
      cursor = read.last;
    }

    // R10 (V3): free workspaces' connections, refreshed here one after another
    // (one execution for all of them) instead of two uncounted executions each.
    const queue = inlineRefreshQueue(freeDue);
    let freeRefresh: FreeRefreshCounts = { ...NO_FREE_REFRESH, due: freeDue.length };
    if (queue.ids.length > 0) {
      const counts: FreeRefreshCounts = await step.run("refresh-free-connections", () =>
        refreshConnectionsInline(queue.ids, day, queue.failedFirst),
      );
      freeRefresh = { ...counts, due: freeDue.length, leftForTomorrow: counts.leftForTomorrow + queue.leftForTomorrow };
    }

    // YouTube API Services policy (2026-11-09): statistics not refreshed in 30
    // days are deleted. Daily here, one step, to stay inside the plan's
    // execution budget (server/connections/youtubeData.ts).
    const purgedYouTubeMetrics: number = await step.run("purge-stale-youtube-metrics", () =>
      purgeStaleYouTubeMetrics(),
    );
    // R100-V: a YouTube result whose connection is gone keeps no video id or
    // link (policy III.D.2.c). A removal clears its own; this clears any left
    // (those removed before R100-V), up to REMOVED_YOUTUBE_LINKS_DAILY_LIMIT a day.
    const clearedYouTubeLinks: number = await step.run("clear-removed-youtube-links", () =>
      clearRemovedYouTubeLinks(),
    );

    // LinkedIn data storage requirements (2026-11-09): a connected page's name
    // and vanity name may be kept eight weeks. Daily: re-read while the token
    // works, delete eight weeks after the last read (server/connections/linkedinData.ts).
    const linkedinOrganizations = await step.run("refresh-linkedin-organization-profiles", () =>
      refreshLinkedInOrganizationProfiles(),
    );

    // 2026-11-10: a Business Profile location chosen before its title was saved
    // gets it here, so Settings can name the connection
    // (server/connections/gbpLocationTitle.ts). Bounded, and a no-op once named.
    const gbpBackfill = await step.run("backfill-gbp-location-titles", () =>
      backfillGbpLocationTitles(),
    );
    // A token refresh in that step can find a Google grant dead and flag the
    // connection. `refresh-connection` emails the owners only when IT observes the
    // flip, so the ones flagged here are emailed here (same per-day idempotency
    // key, so nobody is emailed twice).
    let gbpReconnectEmails = 0;
    for (const [index, socialConnectionId] of gbpBackfill.flagged.entries()) {
      const notified = await step.run(`notify-gbp-reconnect-${index}`, () =>
        notifyOwnersToReconnect(socialConnectionId, day),
      );
      gbpReconnectEmails += notified.emailed;
    }

    // R5-publishing M1: the warning a week before a sign-in that cannot be renewed
    // ends, the flag once it has, and the reconnect email for every flag that has
    // not had one (a failed post flags without it). Last, so a failing send never
    // holds back the steps above (connectionNotices.ts).
    const connectionNotices = await step.run("connection-notices", () =>
      sendConnectionNotices(startedAt, day),
    );

    const summary = {
      pages,
      connections,
      purgedYouTubeMetrics,
      clearedYouTubeLinks,
      linkedinOrganizations,
      gbpLocationTitles: {
        named: gbpBackfill.named,
        failed: gbpBackfill.failed,
        flagged: gbpBackfill.flagged.length,
        reconnectEmails: gbpReconnectEmails,
      },
      freeRefresh,
      connectionNotices,
    };
    logger.info("[Inngest] Connection health sweep fanned out", summary);
    return summary;
  },
);

/** What one `refresh-connection` run did (the `refresh` step's output). */
export type ConnectionRefreshOutcome =
  | "refreshed"
  | "flagged"
  | "already_flagged"
  | "not_eligible"
  | "gone"
  | "no_refresh"
  | "transient_error";

/**
 * Refresh one connection for the health sweep (the body of the `refresh` step).
 * Never throws for a refresh failure: it is classified instead, so a dead
 * grant or a blip is data, not a failed run. Returns only a label - never a
 * row, token or address.
 */
async function refreshOneConnection(
  socialConnectionId: string,
  deadline: number = publishDeadline(),
): Promise<ConnectionRefreshOutcome> {
  const connection = await prisma.socialConnection.findUnique({ where: { id: socialConnectionId } });
  if (!connection) return "gone";
  // Flagged since the cron paged it (a failed post, an earlier sweep): re-refreshing
  // a dead grant would only re-fail. Its owners hear from the sweep's
  // connection-notices step if nobody has told them yet (R5-publishing M1).
  if (connection.needsReconnect) return "already_flagged";
  // The rule is re-checked now: the event may have waited in the queue while a
  // publish or the metrics sync refreshed the connection.
  if (!isProactiveRefreshEligible(connection, new Date())) return "not_eligible";
  const client = getPlatformClient(connection.platform);
  if (!client?.refreshToken) return "no_refresh";
  const refreshToken = client.refreshToken.bind(client);

  try {
    await refreshConnectionToken(connection, (current) => refreshToken(current, { deadline }), {
      deadline,
    });
    return "refreshed";
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    if (code === CONNECTION_GONE_CODE) return "gone";
    // Flagged by someone else while we waited for the lock: they own the email.
    if (code === CONNECTION_RECONNECT_REQUIRED_CODE) return "already_flagged";

    // A terminal failure flipped needsReconnect inside the refresher
    // (markConnectionNeedsReconnect); a transient one did not. Re-read the flag to
    // tell them apart - the owners are emailed ONLY on the flip.
    const after = await prisma.socialConnection.findUnique({
      where: { id: socialConnectionId },
      select: { needsReconnect: true },
    });
    if (!after) return "gone";
    if (after.needsReconnect) return "flagged";
    logger.warn("[Inngest] Connection refresh failed transiently; retried by the next sweep", {
      socialConnectionId,
      platform: connection.platform,
      code: typeof code === "string" ? code : undefined,
    });
    return "transient_error";
  }
}

/** One `page-<i>` step's output: ids to fan out, free ones to refresh inline. */
type SweepPageRead = { fanOut: string[]; inline: InlineRefreshCandidate[]; last: string | null; count: number };

/**
 * Coordinator's review of R10 (V3): an inline refresh that failed without
 * flagging leaves `refreshFailedAt` set on the unflagged row, so tomorrow's
 * queue gives it one of the failed places, by that time, in their own share
 * of the step's time (inlineRefreshQueue, refreshConnectionsInline). A flag writes
 * its own time there and every refresher's success write clears it, so it
 * means "the last attempt failed" until one succeeds. Best effort: losing
 * the mark only changes the order.
 */
async function markInlineRefreshFailed(socialConnectionId: string): Promise<void> {
  try {
    await prisma.socialConnection.updateMany({
      where: { id: socialConnectionId, needsReconnect: false },
      data: { refreshFailedAt: new Date() },
    });
  } catch (error) {
    logger.warn("[Inngest] Could not record a failed inline refresh", {
      socialConnectionId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** What the sweep's inline refresh of free workspaces' connections did (counts only). */
type FreeRefreshCounts = {
  due: number;
  refreshed: number;
  flagged: number;
  emailed: number;
  /** Not due any more (refreshed elsewhere since the page), gone, or flagged by someone else. */
  unchanged: number;
  /** A blip or an error; the connection is due again tomorrow. */
  failed: number;
  /** Over the daily cap or past the time budget: the soonest ones tomorrow. */
  leftForTomorrow: number;
};

const NO_FREE_REFRESH: FreeRefreshCounts = {
  due: 0,
  refreshed: 0,
  flagged: 0,
  emailed: 0,
  unchanged: 0,
  failed: 0,
  leftForTomorrow: 0,
};

/**
 * R10 (V3): the body of the sweep's `refresh-free-connections` step. Refreshes
 * the given connections one after another, each exactly as `refresh-connection`
 * does (refreshOneConnection: the rule re-checked, the per-connection lock, a
 * dead grant flagged) and, on a flag, emails the owners with the same per-day
 * key. Each catches its own error, so one connection never stops the others or
 * fails the step: a reconnect email that cannot go now is sent by the sweep's
 * connection-notices step, which emails every flag not yet told. One deadline
 * for the whole step (INLINE_REFRESH_BUDGET_MS); none starts with less than a
 * request's window left, and those are left for tomorrow. A retry of the step
 * re-checks each connection, so one refreshed already is not refreshed again.
 * Returns counts only.
 */
async function refreshConnectionsInline(
  ids: readonly string[],
  utcDay: string,
  /** R11 review: the first this many are the reserved failed ones, run in their own share of the time. */
  failedFirst = 0,
): Promise<FreeRefreshCounts> {
  const startedAt = Date.now();
  const deadline = startedAt + INLINE_REFRESH_BUDGET_MS;
  const failedDeadline = Math.min(deadline, startedAt + FAILED_INLINE_REFRESH_SHARE_MS);
  const counts: FreeRefreshCounts = { ...NO_FREE_REFRESH };
  // The failed ones' share ends at failedDeadline; whatever it leaves unused
  // goes to the healthy ones, up to the step's own deadline.
  for (const [group, groupDeadline] of [
    [ids.slice(0, failedFirst), failedDeadline],
    [ids.slice(failedFirst), deadline],
  ] as const) {
    for (const [index, socialConnectionId] of group.entries()) {
      if (remainingMs(groupDeadline) < MIN_REQUEST_WINDOW_MS) {
        counts.leftForTomorrow += group.length - index;
        break;
      }
      await refreshInlineOne(socialConnectionId, groupDeadline, utcDay, counts);
    }
  }
  return counts;
}

/** One connection of the inline refresh, its outcome added to `counts`. */
async function refreshInlineOne(
  socialConnectionId: string,
  deadline: number,
  utcDay: string,
  counts: FreeRefreshCounts,
): Promise<void> {
  let outcome: ConnectionRefreshOutcome;
  try {
    outcome = await refreshOneConnection(socialConnectionId, deadline);
  } catch (error) {
    logger.warn("[Inngest] Inline connection refresh failed; retried by the next sweep", {
      socialConnectionId,
      error: error instanceof Error ? error.message : String(error),
    });
    counts.failed++;
    await markInlineRefreshFailed(socialConnectionId);
    return;
  }
  if (outcome === "refreshed") counts.refreshed++;
  else if (outcome === "transient_error") {
    counts.failed++;
    await markInlineRefreshFailed(socialConnectionId);
  }
  else if (outcome === "flagged") {
    counts.flagged++;
    try {
      counts.emailed += (await notifyOwnersToReconnect(socialConnectionId, utcDay)).emailed;
    } catch (error) {
      logger.warn("[Inngest] Reconnect email not sent yet; the connection-notices step sends it", {
        socialConnectionId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  } else counts.unchanged++;
}

/**
 * Refresh ONE connection for the daily health sweep (2026-11-01 scale audit,
 * jobs, token refresh). Triggered by `connection/refresh.requested`
 * `{ socialConnectionId }`, sent by `connectionHealthSweep` (one per eligible
 * connection of a paid, grandfathered or operator-owned workspace, event id
 * `refresh-<id>-<UTC date>`; free workspaces' are refreshed in the sweep).
 *
 * `concurrency` (at most two constraints per function, V3): one run per
 * connection (the refresh itself is also serialized by the Postgres advisory lock
 * in connectionRefresh.ts, which covers publishes and the metrics sync too), and
 * 10 refreshes in flight overall so the fan-out cannot stampede the platforms'
 * token endpoints. `retries: 2` covers infrastructure failures (the DB); a
 * failed refresh is classified in the step, not thrown.
 *
 * Steps (ids are additive and deterministic):
 *  - `refresh` returns a label: "refreshed", "flagged" (THIS refresh flipped
 *    needsReconnect), "already_flagged", "not_eligible", "gone", "no_refresh"
 *    (the platform has nothing to refresh) or "transient_error" (retried by
 *    tomorrow's sweep, no email).
 *  - `notify-day` and `notify-owners` run only on "flagged". `notify-day`
 *    memoizes the UTC date used in the reconnect idempotency keys;
 *    `notify-owners` emails each workspace owner once.
 * SEC: step outputs are labels and counts only - never tokens or addresses.
 */
export const refreshConnection = inngest.createFunction(
  {
    id: "refresh-connection",
    name: "Refresh Connection",
    retries: 2,
    concurrency: refreshConnectionConcurrency(),
  },
  { event: "connection/refresh.requested" },
  async ({ event, step }) => {
    // `event.data` is untyped (schemaless Inngest client).
    const socialConnectionId: string = event.data.socialConnectionId;

    const outcome: ConnectionRefreshOutcome = await step.run("refresh", () =>
      refreshOneConnection(socialConnectionId),
    );

    let emailed = 0;
    if (outcome === "flagged") {
      // Memoized so every attempt of `notify-owners` uses the same day (and so the
      // same idempotency keys), even across UTC midnight.
      const utcDay: string = await step.run("notify-day", () =>
        new Date().toISOString().slice(0, 10),
      );
      const notified = await step.run("notify-owners", () =>
        notifyOwnersToReconnect(socialConnectionId, utcDay),
      );
      emailed = notified.emailed;
    }

    return { socialConnectionId, outcome, emailed };
  },
);

/**
 * The daily problems email (2026-11-10): one email per owner whose workspaces
 * have a failed post, a connection to reconnect or a post waiting for approval
 * (logic in problemDigest.ts). Two steps at most, and one on a day with no
 * problems. `collect` is read-only and memoizes the run's time, so a retry of
 * `send` uses the same UTC day in the `digest/<userId>/<day>` idempotency key
 * and emails nobody twice. 12:00 UTC is a free slot in the cadence map above.
 * SEC: step outputs are ids, names and counts; addresses are read inside `send`.
 */
export const dailyProblemDigest = inngest.createFunction(
  {
    id: "daily-problem-digest",
    name: "Daily Problem Digest",
    singleton: { mode: "skip" },
  },
  { cron: "0 12 * * *" },
  async ({ step }) => {
    const collected = await step.run("collect", async () => {
      const now = new Date();
      return { now: now.toISOString(), digests: await collectProblemDigests(now) };
    });
    if (collected.digests.length === 0) return { digests: 0, sent: 0, failed: 0, left: 0 };

    const result = await step.run("send", () =>
      sendProblemDigests(collected.digests, new Date(collected.now)),
    );
    const summary = { digests: collected.digests.length, ...result };
    logger.info("[Inngest] Daily problem digest sent", summary);
    return summary;
  },
);

/**
 * The new Google review email (2026-11-10): owners hear the same day that their
 * listing got a review (logic in reviewAlerts.ts). At most three steps, each
 * safe to run twice: `collect` lists the Google connections oldest-checked
 * first and memoizes the run's time; `check` asks Google for each one's newest
 * reviews for at most 120 s (the rest carry on tomorrow); `send` emails the
 * owners and only then saves each listing's marker, under the
 * `reviews/<userId>/<locationName>/<day>` idempotency key: one email per
 * owner, location and day, even when one Google login is connected in several
 * workspaces. A day with nothing
 * new runs no `send` and reads no listing twice. 13:00 UTC is a free
 * slot in the cadence map above, an hour after the daily problems email.
 * SEC: step outputs are ids and counts only. `send` reads the review text again
 * from Google and the owners' addresses itself; neither is stored.
 */
export const googleReviewAlerts = inngest.createFunction(
  {
    id: "google-review-alerts",
    name: "Google Review Alerts",
    singleton: { mode: "skip" },
  },
  { cron: "0 13 * * *" },
  async ({ step }) => {
    const collected = await step.run("collect", async () => ({
      now: new Date().toISOString(),
      connectionIds: await collectReviewAlertConnections(),
    }));
    const connections = collected.connectionIds.length;
    if (connections === 0) return { connections };

    const now = new Date(collected.now);
    const checked = await step.run("check", () => checkReviewConnections(collected.connectionIds, now));
    const { alerts, ...counts } = checked;
    if (alerts.length === 0) return { connections, ...counts, alerts: 0 };

    const sent = await step.run("send", () => sendReviewAlerts(alerts, now));
    const summary = {
      connections,
      ...counts,
      alerts: alerts.length,
      sent: sent.sent,
      sendFailed: sent.failed,
      sendLeft: sent.left,
    };
    logger.info("[Inngest] Google review alerts sent", summary);
    return summary;
  },
);

/**
 * Post numbers for Instagram, Facebook Pages, LinkedIn and Pinterest
 * (2026-11-10), stored where the YouTube numbers are (logic in
 * socialMetricsSync.ts). Daily and one step, because the plan's monthly
 * executions are more than half used: the step reads for at most 210 s and its
 * rows are upserts, so a re-run writes the same rows again. Reading changes
 * nothing on the platforms. SEC: the step output is counts only.
 */
export const socialPostMetricsSync = inngest.createFunction(
  {
    id: "social-post-metrics-sync",
    name: "Social Post Metrics Sync",
    singleton: { mode: "skip" },
  },
  { cron: "45 10 * * *" },
  async ({ step }) => {
    const summary = await step.run("sync", () => syncSocialPostMetrics(new Date()));
    logger.info("[Inngest] Social post numbers synced", summary);
    return summary;
  },
);

/**
 * The monthly report email (18b): each workspace that published anything in
 * the month just ended gets one email to its owners (logic in
 * monthlyReportEmail.ts). 15:00 UTC on the 1st, 2nd and 3rd, one step each:
 * three executions a month. A run stops starting workspaces after 150 s and
 * the next day's carries on from the per-workspace marker.
 * SEC: the step output is counts only; addresses are read inside the step.
 */
export const monthlyReportEmail = inngest.createFunction(
  {
    id: "monthly-report-email",
    name: "Monthly Report Email",
    singleton: { mode: "skip" },
  },
  { cron: "0 15 1-3 * *" },
  async ({ step }) => {
    const summary = await step.run("send", () => runMonthlyReportEmails());
    logger.info("[Inngest] Monthly report emails sent", summary);
    return summary;
  },
);

/**
 * The Monday email: what last week brought, one email to each owner with the
 * switch on (logic in mondayEmail.ts). Mondays at 13:30 UTC, one step: about
 * nine executions a month. A run starts no workspace after 240 s.
 * SEC: the step output is counts only; addresses are read inside the step.
 */
export const mondayEmail = inngest.createFunction(
  {
    id: "monday-email",
    name: "Monday Email",
    singleton: { mode: "skip" },
  },
  { cron: "30 13 * * 1" },
  async ({ step }) => {
    const summary = await step.run("send", () => runMondayEmails());
    logger.info("[Inngest] Monday emails sent", summary);
    return summary;
  },
);

/**
 * The trial emails (21b): a reminder 3 days before a trial ends and a notice
 * once it has ended, each once per workspace (logic in billing/reminders.ts).
 * Unless payments are configured (billing on, Stripe set up, a price) it
 * returns before any step, so no email points at a plan button that is not
 * there (fix round 1). Otherwise one step that sends at most 40 emails. 16:00 UTC,
 * after the other daily emails. SEC: the step output is counts only.
 */
export const billingReminders = inngest.createFunction(
  {
    id: "billing-reminders",
    name: "Billing Reminders",
    singleton: { mode: "skip" },
  },
  { cron: "0 16 * * *" },
  async ({ step }) => {
    if (!paymentsConfigured()) return { skipped: "payments not configured" };
    const summary = await step.run("send", () => runBillingReminders(new Date()));
    logger.info("[Inngest] Billing reminders sent", summary);
    return summary;
  },
);

/**
 * R82-OP: the operator's daily self-check (logic in selfCheck.ts): four grouped
 * queries and, only when a line was crossed, one email to the operator. 07:35
 * UTC is a free slot in the cadence map above (the hourly jobs run at :00,
 * :15, :30 and :45, the scanner every 10 minutes). One step: two executions a
 * day, about 62 a month. SEC: the step output is two counts.
 */
export const operatorSelfCheck = inngest.createFunction(
  {
    id: "operator-self-check",
    name: "Operator Self Check",
    singleton: { mode: "skip" },
  },
  { cron: "35 7 * * *" },
  async ({ step }) => {
    const summary = await step.run("check", () => runSelfCheck(new Date()));
    logger.info("[Inngest] Operator self-check done", summary);
    return summary;
  },
);

/**
 * Weekly auto-fill's daily check (2026-12-16; logic in server/autoFill/run.ts):
 * each workspace with auto-fill on whose week to fill (Thursday to Sunday in
 * the owner's zone) is not filled yet gets one run event. One step, and a
 * second only on a day something is due. The event id names the week, the
 * attempt and the UTC day (R12): a tick sent twice starts each run once, while
 * a run that skipped without writing a row (so its attempt number stays the
 * same) is not dropped as a repeat the next day, since Inngest dedupes an id
 * for 24 hours. The day is saved with the check, so a replayed send keeps it.
 * The singleton stops two checks overlapping. 14:00 UTC is a free slot in the
 * cadence map above. SEC: the step output is ids, week keys, attempt numbers
 * and a date.
 */
export const autoFillDaily = inngest.createFunction(
  {
    id: "auto-fill-daily",
    name: "Weekly Auto-fill Daily Check",
    singleton: { mode: "skip" },
  },
  { cron: "0 14 * * *" },
  async ({ step }) => {
    const { day, due } = await step.run("collect", async () => {
      const now = new Date();
      return { day: now.toISOString().slice(0, 10), due: await collectAutoFillDue(now) };
    });
    if (due.length === 0) return { due: 0 };

    await step.sendEvent(
      "start-runs",
      due.map(({ workspaceId, weekKey, attempt }) => ({
        id: `auto-fill/${workspaceId}/${weekKey}/${attempt}/${day}`,
        name: AUTO_FILL_RUN_EVENT,
        data: { workspaceId, kind: "week" as const, weekKey },
      })),
    );
    logger.info("[Inngest] Weekly auto-fill runs started", { due: due.length });
    return { due: due.length };
  },
);

/** The run's event data, or null when the payload is not one (the failure event carries it as sent). */
function autoFillRunEventData(raw: unknown): AutoFillRunEventData | null {
  const data = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  const { workspaceId } = data;
  if (typeof workspaceId !== "string" || workspaceId.length === 0) return null;
  if (data.kind === "week" && typeof data.weekKey === "string") {
    return { workspaceId, kind: "week", weekKey: data.weekKey };
  }
  if (data.kind === "now" && typeof data.requestedAt === "string" && !Number.isNaN(Date.parse(data.requestedAt))) {
    return { workspaceId, kind: "now", requestedAt: data.requestedAt };
  }
  return null;
}

/** The parts of Inngest's `inngest/function.failed` payload failAutoFillRun reads. */
interface AutoFillRunFailureArgs {
  event: { data: { function_id?: string; run_id?: string; event: { data?: unknown } } };
  error: unknown;
  step: { run(id: string, fn: () => Promise<unknown>): Promise<unknown> };
}

/**
 * `onFailure` for autoFillRun: a run that used up its retries (the AI ranking
 * failed three times, the AI budget was spent) is marked failed, so the next
 * day's check tries the week again. After the owner's Sunday try, the week's
 * last, or after a failed "Fill the next 7 days now", the owners get the
 * could-not-fill email, in a step of its own so a send that fails is retried
 * without marking the run twice.
 */
export async function failAutoFillRun({ event, error, step }: AutoFillRunFailureArgs): Promise<void> {
  const data = autoFillRunEventData(event.data.event.data);
  if (!data) {
    logger.error("[Inngest] Auto-fill run failed without its workspace; nothing to mark", {
      functionId: event.data.function_id,
      runId: event.data.run_id,
      error,
    });
    return;
  }
  const failed = (await step.run("mark-failed", () => markRunFailed(data, new Date()))) as Awaited<
    ReturnType<typeof markRunFailed>
  >;
  logger.warn("[Inngest] Auto-fill run failed", {
    workspaceId: data.workspaceId,
    autoFillRunId: failed.runId,
    sendCouldNotFill: failed.sendCouldNotFill,
    error,
  });
  const { runId } = failed;
  if (failed.sendCouldNotFill && runId) {
    const noneReadable = error instanceof Error && error.message.includes(NO_FILE_READABLE);
    await step.run("email-could-not-fill", () =>
      sendAutoFillEmails(runId, { couldNotFill: true, ...(noneReadable ? { noneReadable } : {}) }),
    );
  }
}

/**
 * One workspace's auto-fill run (2026-12-16; logic in server/autoFill/run.ts),
 * for the week the daily check sent or for "Fill the next 7 days now".
 * `prepare` opens the run and finds the free times and the files, and finishes
 * it when there is nothing to pick for (R17: then only the email is left);
 * `pick` is one AI ranking, which also groups photos into posts; each chosen post's caption is its own step, so a slow one is
 * retried alone and each is written avoiding the ones before it; `book` makes
 * ordinary scheduled posts; `picture-posts`, only with that switch on, books up
 * to two pictures the app makes at times the photos left empty (without new
 * files the run goes to it straight from `prepare`); `email` sends on its own, so a send that fails is
 * retried without booking again. One run per workspace at a time, so two runs
 * never book the same file or time. About one step per post plus four, or five.
 * SEC: step outputs are ids, times, captions and counts, never frames or file
 * addresses.
 */
export const autoFillRun = inngest.createFunction(
  {
    id: "auto-fill-run",
    name: "Weekly Auto-fill Run",
    concurrency: { key: "event.data.workspaceId", limit: 1 },
    retries: 2,
    onFailure: failAutoFillRun,
  },
  { event: AUTO_FILL_RUN_EVENT },
  async ({ event, step }) => {
    const data = autoFillRunEventData(event.data);
    if (!data) throw new NonRetriableError("Missing required data");

    const prepared = await step.run("prepare", () => prepareAutoFillRun(data, new Date()));
    if (prepared.outcome === "skip") return { skipped: prepared.reason };
    const { runId } = prepared;

    let booked = 0;
    let noPicture: NoPictureReason | undefined;
    let counts = { filesConsidered: 0, leftOutForChildren: 0 };
    if (prepared.outcome === "ready" && prepared.candidates.length > 0) {
      const picked = await step.run("pick", () => pickForRun(runId));
      const captions: { mediaItemId: string; morePhotoIds?: string[]; caption: string | null }[] = [];
      for (const post of picked.chosen) {
        const written = captions.flatMap((entry) => (entry.caption ? [entry.caption] : []));
        const caption = await step.run(`caption-${post.id}`, () =>
          captionForRun(runId, post.id, written, post.morePhotoIds),
        );
        captions.push({ mediaItemId: post.id, morePhotoIds: post.morePhotoIds, caption });
      }
      // R17: no caption at all means the AI is down or its budget is spent.
      // Booking blank posts would be worse than trying again; the failure
      // handler marks the run, and the next daily check retries within its cap.
      if (captions.length > 0 && captions.every((entry) => entry.caption === null)) {
        throw new NonRetriableError("Auto-fill could not write any caption.");
      }
      // R13: the files the pick was shown; a video without frames never was.
      counts = { filesConsidered: picked.considered, leftOutForChildren: picked.leftOutForChildren };
      const result = await step.run("book", () => bookForRun(runId, captions, prepared.times, counts));
      // M3: turned off during the run; the owner asked for no more, so no email.
      if (result.turnedOff) return { autoFillRunId: runId, booked: result.booked, skipped: "off" };
      booked = result.booked;
    }
    // Absent in a run prepared before the release that brought it: that run goes on as it began.
    if (prepared.outcome === "ready" && prepared.picturePosts) {
      const pictures = await step.run("picture-posts", () => makePicturePosts(runId, counts, prepared.times));
      booked = pictures.booked;
      noPicture = pictures.reason;
      // M3 again; posts booked before it was turned off are still announced.
      if (noPicture === "off" && booked === 0) return { autoFillRunId: runId, booked, skipped: "off" };
    }

    const noFreeTimes = prepared.outcome === "finished" && prepared.noFreeTimes;
    const emailed = await step.run("email", () => {
      if (noFreeTimes) return sendAutoFillEmails(runId, { noFreeTimes: true });
      return noPicture ? sendAutoFillEmails(runId, { noPicture }) : sendAutoFillEmails(runId);
    });
    const summary = { autoFillRunId: runId, booked, sent: emailed.sent, sendFailed: emailed.failed };
    logger.info("[Inngest] Weekly auto-fill run done", summary);
    return summary;
  },
);

export const inngestFunctions = [
  publishToAllPlatforms,
  mediaRetentionSweep,
  retryPlatforms,
  scheduledPostScanner,
  sendNotification,
  youtubePostMetricsSync,
  stalePostJobSweep,
  connectionHealthSweep,
  refreshConnection,
  dailyProblemDigest,
  googleReviewAlerts,
  socialPostMetricsSync,
  monthlyReportEmail,
  mondayEmail,
  billingReminders,
  orphanBlobSweep,
  operatorSelfCheck,
  autoFillDaily,
  autoFillRun,
];
