import type { SocialConnection } from "@prisma/client";

import { assertOk } from "@/lib/assertOk";
import {
  GBP_ACCESS_REFUSED_TEXT,
  GBP_LOCATION_GONE_TEXT,
  asStorageReadFailure,
  googleSetupRefusedMessage,
} from "@/lib/publishFailureText";
import { googleFailureKind, googlePublish403, isExpiredTokenRejection, withGoogleTokenRetry } from "@/server/googleFailure";
import { prisma } from "@/lib/db";
import { resolveGooglePostMetadata } from "@/lib/googlePostOptions";
import { blobLogRef } from "@/lib/blobKey";
import { DEFAULT_FETCH_TIMEOUT_MS, fetchWithinLimit, fetchWithTimeout } from "@/lib/fetchWithTimeout";
import { PLATFORM_CAPTION_LIMITS } from "@/lib/platformLimits";
import { trackedGoogleButtonUrl } from "@/lib/trackingTags";
import { truncateGraphemesAtWord } from "@/lib/truncate";

import { connectionTokenChangedError, flagRejectedToken } from "./connectionHealth";
import { refreshConnectionToken } from "./connectionRefresh";
import { resolveGbpLocationName } from "./gbpLocation";
import { BLOB_READ_FAILED_CODE } from "./largeUpload";
import { refreshGoogleToken, refreshGoogleTokenEarly } from "./googleTokens";
import { commitRequest, readCommitBody, requireCommitId } from "./commitCall";
import { budgetedTimeout } from "./publishBudget";
import { classifyRateLimit, readGoogleErrorBody } from "./rateLimited";
import type {
  GoogleBusinessPostMetadata,
  PlatformClient,
  PublishContext,
  PublishResult,
  TextPublishContext,
} from "./types";

// Google Business Profile client (posts that appear on Google Search and Maps)
//
// For the business location in SocialConnection.metadata.locationName, a photo
// is published as a Business Profile post (localPosts, an "Update" with the
// caption) and a video is added to the location's media gallery.
//
// Token refresh is delegated to the shared `refreshGoogleToken` helper
// (src/server/platforms/googleTokens.ts), which updates ONLY accessToken +
// expiresAt (never refreshToken). It throws `GOOGLE_TOKEN_REFRESH_FAILED` on a
// non-2xx from the token endpoint (previously `GBP_TOKEN_REFRESH_FAILED`); no
// caller branches on that code — the job runner records whatever `error.code`
// is present for per-platform failure isolation.

// Google's photo and video guidelines (support.google.com/business/answer/6103862,
// checked 2026-11-15): photos "Format: JPG or PNG", "Size: Between 10 KB and
// 5 MB", 250 px minimum; videos "Up to 30 seconds long", "Up to 75 MB", "720p
// or higher". Google's 400 doesn't say which part it refused: a photo post's
// may also be its caption, button or event/offer details, so the text names
// them last.
// R22 platform-clients L1: a token within 5 minutes of expiry is refreshed
// first (refreshGoogleTokenEarly), so a slow store-code lookup never sends a
// dead one (a 401 would read "Reconnect").

const GBP_PHOTO_REFUSED_TEXT =
  "Google did not accept this post, so nothing was posted. Check the photo meets Google's rules: JPG or PNG, between 10 KB and 5 MB, at least 250 by 250 pixels. If it does, check the caption, the button link and any event or offer details.";
// R23 platform-clients L2: a text-only post has no photo to check, so its 400
// names the rest of what was sent.
const GBP_TEXT_REFUSED_TEXT =
  "Google did not accept this post, so nothing was posted. Check the caption, the button link and any event or offer details.";
// R72 RD item 5: on 30 Nov Google refused a video that met every limit, so the
// limits are named as what Google takes, not as the cause, and the text says
// what to do when the video fits.
// 2 Dec 2026: the cause of that refusal. The video went as `sourceUrl` (our
// Blob link), and Google fetches a link only up to 25 MiB: its 400 on the
// retry read "Media fetch response bytes too large (max: 26214400B)" for a
// 43.9 MB, 24.8 s video. Google's 75 MB limit is for an uploaded file, so every
// video is now uploaded as bytes (uploadVideo), and this text is accurate again.
const GBP_VIDEO_REFUSED_TEXT =
  "Google didn't accept this video for your Business Profile, so nothing was posted there. Google takes videos up to 30 seconds and 75 MB, at 720p or higher. If yours fits, retry it in Activity; if it fails again, post it as a photo or skip Google for this post.";

/** Google's video limit, read as MiB so a video Google accepts is never blocked. */
const GBP_VIDEO_MAX_BYTES = 75 * 1024 * 1024;

/** A video over {@link GBP_VIDEO_MAX_BYTES}, refused before Google is called. */
function gbpVideoTooLargeText(bytes: number): string {
  // Rounded up, so a video just over the limit never reads "75 MB".
  const mb = Math.ceil((bytes / (1024 * 1024)) * 10) / 10;
  return `Google takes videos up to 75 MB; this one is ${mb} MB, so nothing was posted to Google. Use a shorter or smaller video, or skip Google for this post.`;
}

/** The storage download and the byte upload each move the whole file. */
const GBP_VIDEO_TRANSFER_TIMEOUT_MS = 120_000;

/** The code a row is flagged with when Google refuses its token on a post (an API 401). */
const GBP_RECONNECT_CODE = "GBP_RECONNECT_REQUIRED";

/** The store-code lookup's 403 for a missing permission; read as the reconnect sentence (publishErrorMessage). */
const GBP_LOOKUP_PERMISSION_TEXT = "Reconnect Google Business Profile in Settings and allow access, then retry.";

/**
 * R25 platform-clients L2: Google answered the post with 401. The row is
 * flagged, guarded by the tokens this call sent (after any refresh), so
 * Settings shows Reconnect, as for the other platforms; if the stored tokens
 * changed meanwhile nothing is flagged and the retryable
 * CONNECTION_TOKEN_CHANGED is thrown. Nothing was posted.
 */
async function throwGbpReconnect(connection: SocialConnection): Promise<never> {
  const snapshot = { id: connection.id, accessToken: connection.accessToken ?? "", refreshToken: connection.refreshToken };
  if ((await flagRejectedToken(snapshot, GBP_RECONNECT_CODE)) === "superseded") throw connectionTokenChangedError();
  throw Object.assign(
    new Error("Google no longer accepts this connection. Reconnect Google Business Profile in Settings."),
    { code: GBP_RECONNECT_CODE },
  );
}

/**
 * R26 platform-clients L4: a 403 on a post follows the one rule for Google
 * posts (googlePublish403): our own API setup or quota reads try-later (and is
 * logged there), as does a body that couldn't be read (R38); anything else is
 * access, the connected Google account may no longer manage the listing
 * (GBP_ACCESS_REFUSED_TEXT). Never the post breaking Google's rules. Null for
 * any other status. Code and status are kept.
 */
async function forbiddenText(response: Response): Promise<string | null> {
  if (response.status !== 403) return null;
  return googlePublish403("google_business_profile", await readGoogleErrorBody(response)) === "setup"
    ? googleSetupRefusedMessage("google_business_profile")
    : GBP_ACCESS_REFUSED_TEXT;
}

/**
 * R26 lead review: sends the post (the commit call) with the connection's
 * token. A 401 on a token already past its stored expiry (the early refresh
 * failed, then a long store-code lookup) is no refusal: Google created
 * nothing, so the token is refreshed once and the post sent once more. A
 * terminal refresh flags the row itself and its failure is thrown; a 401 on
 * a fresh token flags the row (throwGbpReconnect), as before.
 */
async function sendWithFreshToken(
  connection: SocialConnection,
  deadline: number | undefined,
  send: (accessToken: string) => Promise<Response>,
): Promise<Response> {
  return (await sendWithFreshTokenOn(connection, deadline, send)).response;
}

/**
 * {@link sendWithFreshToken}, also handing back the connection it last sent
 * with, so a video's later steps use the token a refresh just renewed.
 */
async function sendWithFreshTokenOn(
  connection: SocialConnection,
  deadline: number | undefined,
  send: (accessToken: string) => Promise<Response>,
): Promise<{ response: Response; connection: SocialConnection }> {
  const response = await send(connection.accessToken ?? "");
  if (response.status !== 401) return { response, connection };
  if (!isExpiredTokenRejection({ status: 401 }, { expiresAt: connection.expiresAt })) await throwGbpReconnect(connection);
  void response.body?.cancel().catch(() => {});
  const renewed = await refreshConnectionToken(
    connection,
    (current) => refreshGoogleToken(current, { deadline }),
    { deadline },
  );
  const again = await send(renewed.accessToken ?? "");
  if (again.status === 401) await throwGbpReconnect(renewed);
  return { response: again, connection: renewed };
}

/**
 * A failed answer from startUpload or the byte upload. Nothing a customer can
 * see exists yet, so these are ordinary failures, never PUBLISH_UNCONFIRMED: a
 * 429 is RATE_LIMITED, a 5xx keeps its status (retried in-step), a 403 reads
 * as the media create's, any other 4xx is the video refusal. assertOk logs
 * Google's error body, which is how the 2 Dec cause was found.
 */
async function assertUploadStepOk(
  response: Response,
  failure: { code: string; prefix: string },
  onLocation = false,
): Promise<void> {
  const limited = await classifyRateLimit("google_business_profile", response);
  if (limited) throw limited;
  const forbidden = await forbiddenText(response);
  const gone = onLocation && (await locationGone(response));
  await assertOk(response, failure).catch((error: Error & { status?: number }) => {
    if (error.status !== undefined && error.status >= 400 && error.status < 500) error.message = GBP_VIDEO_REFUSED_TEXT;
    if (forbidden) error.message = forbidden;
    if (gone) error.message = GBP_LOCATION_GONE_TEXT;
    throw error;
  });
}

/**
 * R105-P: a 404 on a call made on the chosen location itself means Google
 * can't find the location any more, as googleFailure.ts reads a 404 on the
 * location's review calls. Fix round 2: only the calls whose path names the
 * location first (localPosts, and the video's media:startUpload); a 404 on the
 * media create, after startUpload worked on the same location, is more likely
 * the uploaded file. Only Google's own JSON error (`{"error": {...}}`), read
 * from a clone: an HTML 404 page from a proxy says nothing about the location.
 */
async function locationGone(response: Response): Promise<boolean> {
  if (response.status !== 404) return false;
  const text = await response.clone().text().catch(() => "");
  try {
    const parsed = JSON.parse(text) as { error?: unknown } | null;
    return typeof parsed?.error === "object" && parsed.error !== null;
  } catch {
    return false;
  }
}

function videoTooLargeError(bytes: number): Error & { code: string } {
  return Object.assign(new Error(gbpVideoTooLargeText(bytes)), { code: "GBP_VIDEO_TOO_LARGE" });
}

/**
 * Google's upload, steps 1 and 2 (developers.google.com/my-business/content/upload-photos,
 * read 2 Dec 2026): the video is read from storage, a data reference is
 * started, and the bytes are uploaded to it. Neither step creates anything a
 * customer can see, so a failure here is safe to retry. Storage is read first,
 * so a video too large or unreadable never reaches Google. Returns the
 * reference for the media create and the connection to send it with.
 */
async function uploadVideo(
  connection: SocialConnection,
  locationName: string,
  mediaItem: PublishContext["mediaItem"],
  deadline: number | undefined,
): Promise<{ resourceName: string; connection: SocialConnection }> {
  const recorded = typeof mediaItem.sizeBytes === "number" && mediaItem.sizeBytes > 0 ? mediaItem.sizeBytes : null;
  if (recorded !== null && recorded > GBP_VIDEO_MAX_BYTES) throw videoTooLargeError(recorded);

  // fetchWithTimeout's own limit stops at the headers; the signal bounds the body.
  const downloadTimeoutMs = budgetedTimeout(GBP_VIDEO_TRANSFER_TIMEOUT_MS, deadline);
  const download = await fetchWithTimeout(
    mediaItem.storageLocation,
    { signal: AbortSignal.timeout(downloadTimeoutMs) },
    downloadTimeoutMs,
  );
  await assertOk(download, { code: BLOB_READ_FAILED_CODE, prefix: "Failed to fetch video from storage" }).catch(
    (error: unknown) => {
      throw asStorageReadFailure(error, "video");
    },
  );
  const bytes = Buffer.from(await download.arrayBuffer());
  if (bytes.byteLength > GBP_VIDEO_MAX_BYTES) throw videoTooLargeError(bytes.byteLength);

  console.log("[GBP] Uploading the video to Google", {
    storageLocation: blobLogRef(mediaItem.storageLocation),
    sizeBytes: bytes.byteLength,
  });

  const started = await sendWithFreshTokenOn(connection, deadline, (token) =>
    fetchWithinLimit(
      `https://mybusiness.googleapis.com/v4/${locationName}/media:startUpload`,
      { method: "POST", headers: { Authorization: `Bearer ${token}` } },
      budgetedTimeout(DEFAULT_FETCH_TIMEOUT_MS, deadline),
    ),
  );
  await assertUploadStepOk(
    started.response,
    { code: "GBP_START_UPLOAD_FAILED", prefix: "Failed to start the video upload to Google Business Profile" },
    true,
  );
  const ref = (await started.response.json().catch(() => null)) as { resourceName?: unknown } | null;
  const resourceName = ref?.resourceName;
  if (typeof resourceName !== "string" || !resourceName) {
    throw Object.assign(
      new Error("Google didn't start the video upload, so nothing was posted there. Try again later."),
      { code: "GBP_START_UPLOAD_FAILED" },
    );
  }

  const uploaded = await sendWithFreshTokenOn(started.connection, deadline, (token) =>
    fetchWithinLimit(
      `https://mybusiness.googleapis.com/upload/v1/media/${resourceName}?upload_type=media`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": mediaItem.mimeType },
        body: bytes,
      },
      budgetedTimeout(GBP_VIDEO_TRANSFER_TIMEOUT_MS, deadline),
    ),
  );
  await assertUploadStepOk(uploaded.response, {
    code: "GBP_UPLOAD_VIDEO_FAILED",
    prefix: "Failed to upload the video to Google Business Profile",
  });
  // Only the 2xx matters; release the connection.
  void uploaded.response.body?.cancel().catch(() => {});

  return { resourceName, connection: uploaded.connection };
}

export const googleBusinessProfileClient: PlatformClient = {
  async publishVideo(ctx: PublishContext): Promise<PublishResult> {
    let { socialConnection } = ctx;
    const { mediaItem, deadline } = ctx;

    // Check if token needs refresh. 2026-11-01 scale audit (step budget, Task 7):
    // every request below ends by the step deadline (ctx.deadline) and none is
    // started with under 5 s left (PUBLISH_TIME_BUDGET_EXCEEDED, nothing sent).
    // The refresh runs under the per-connection lock (2026-11-01 scale audit,
    // jobs, token refresh), so a concurrent publish or the health sweep never
    // refreshes the same connection at once.
    socialConnection = await refreshGoogleTokenEarly(socialConnection, (stored) =>
      refreshConnectionToken(stored, (current) => refreshGoogleToken(current, { deadline }), { deadline }),
    );

    if (!socialConnection.accessToken) {
      const error = new Error("Missing access token for Google Business Profile") as Error & { code: string };
      error.code = "GBP_NO_ACCESS_TOKEN";
      throw error;
    }

    const located = await ensureLocationName(socialConnection, deadline);
    const { locationName } = located;
    socialConnection = located.connection;

    // A photo becomes a Business Profile post (an "Update" with the caption, shown
    // on Google Search and Maps). Until 2026-11 it was only added to the photo
    // gallery, without the caption. A video still goes to the gallery: Google
    // documents photos only for posts.
    const isPhoto = mediaItem.mimeType?.startsWith("image/") ?? true;

    console.log(isPhoto ? "[GBP] Creating post" : "[GBP] Adding video to the gallery", {
      locationName,
      storageLocation: blobLogRef(mediaItem.storageLocation),
      mimeType: mediaItem.mimeType,
    });

    // 2026-11-01 scale audit (jobs H6, Review Focus 5): the POST below is the
    // commit call. A 5xx, a timeout or a dropped connection after it was sent is
    // PUBLISH_UNCONFIRMED (the post or media item may exist) and is never re-run;
    // a 4xx / 429 is returned and handled below. The timeout is clamped to the
    // remaining step budget; a spent budget throws PUBLISH_TIME_BUDGET_EXCEEDED
    // BEFORE the request is sent (safe to retry).
    const request = isPhoto
      ? {
          url: `https://mybusiness.googleapis.com/v4/${locationName}/localPosts`,
          // The options apply to a post only; a video (below) ignores them.
          body: buildLocalPostBody(ctx.caption, mediaItem.storageLocation, await resolvePostOptions(ctx)),
          failure: {
            code: "GBP_CREATE_POST_FAILED",
            prefix: "Failed to create the Google Business Profile post",
          },
          refused: GBP_PHOTO_REFUSED_TEXT,
        }
      : await (async () => {
          // Bytes, never a link: Google fetches a link only up to 25 MiB (2 Dec).
          const upload = await uploadVideo(socialConnection, locationName, mediaItem, deadline);
          socialConnection = upload.connection;
          return {
            url: `https://mybusiness.googleapis.com/v4/${locationName}/media`,
            body: {
              mediaFormat: "VIDEO",
              // ADDITIONAL, not COVER, to avoid COVER's strict aspect ratio.
              locationAssociation: { category: "ADDITIONAL" },
              dataRef: { resourceName: upload.resourceName },
            },
            failure: {
              code: "GBP_CREATE_MEDIA_FAILED",
              prefix: "Failed to create media item in Google Business Profile",
            },
            refused: GBP_VIDEO_REFUSED_TEXT,
          };
        })();

    const createRes = await sendWithFreshToken(socialConnection, deadline, (token) =>
      commitRequest("google_business_profile", () =>
        fetchWithinLimit(
          request.url,
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${token}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify(request.body),
          },
          budgetedTimeout(DEFAULT_FETCH_TIMEOUT_MS, deadline),
        ),
      ),
    );

    // 2026-11-01 scale audit (platform limits): GBP answers an excess (300 QPM
    // per API, 10 edits/min per profile) with HTTP 429 -> RATE_LIMITED.
    const limited = await classifyRateLimit("google_business_profile", createRes);
    if (limited) throw limited;
    const forbidden = await forbiddenText(createRes);
    // localPosts only: a video's media create is not mapped (locationGone).
    const gone = isPhoto && (await locationGone(createRes));

    // A 400 (INVALID_ARGUMENT) is Google refusing what was sent: say what it
    // accepts. Code and status are kept, so retrying stays exactly as before.
    await assertOk(createRes, request.failure).catch((error: Error & { status?: number }) => {
      if (error.status === 400) error.message = request.refused;
      if (forbidden) error.message = forbidden;
      if (gone) error.message = GBP_LOCATION_GONE_TEXT;
      throw error;
    });

    // The create answered 2xx, so the post or item may exist: an unreadable body
    // is PUBLISH_UNCONFIRMED, not a failure to retry (final review F4). So is a
    // body that parsed but has no resource `name` (2026-11-02 scale audit).
    const created = await readCommitBody<{ name?: unknown; state?: unknown } | null>(
      "google_business_profile",
      createRes,
      "json",
    );
    const externalPostId = requireCommitId("google_business_profile", created?.name, "name");

    // A post Google refused under its content policy exists but is never shown.
    if (isPhoto && created?.state === "REJECTED") {
      const error = new Error(
        "Google rejected this Business Profile post under its content policy, so it is not shown. Edit the caption and try again.",
      ) as Error & { code: string };
      error.code = "GBP_POST_REJECTED";
      throw error;
    }

    console.log(isPhoto ? "[GBP] Post created" : "[GBP] Media created successfully", {
      externalPostId,
      state: created?.state,
    });

    return {
      externalPostId,
    };
  },

  /**
   * A post without a photo (2026-11-10): a local post with the summary and no
   * `media`. Google's LocalPost reference (read 2026-11-10,
   * https://developers.google.com/my-business/reference/rest/v4/accounts.locations.localPosts)
   * marks only `topicType` required (and `event` for EVENT and OFFER); `media` is
   * not. The post's own options, or the workspace's default button, apply
   * exactly as for a photo. Never the gallery: a text post is always a post.
   */
  async publishText(ctx: TextPublishContext): Promise<PublishResult> {
    let { socialConnection } = ctx;
    const { deadline } = ctx;

    // As publishVideo: refresh under the per-connection lock when expired or about to.
    socialConnection = await refreshGoogleTokenEarly(socialConnection, (stored) =>
      refreshConnectionToken(stored, (current) => refreshGoogleToken(current, { deadline }), { deadline }),
    );

    if (!socialConnection.accessToken) {
      const error = new Error("Missing access token for Google Business Profile") as Error & { code: string };
      error.code = "GBP_NO_ACCESS_TOKEN";
      throw error;
    }

    const located = await ensureLocationName(socialConnection, deadline);
    const { locationName } = located;
    socialConnection = located.connection;
    const body = buildLocalPostBody(ctx.caption, null, await resolvePostOptions(ctx));

    console.log("[GBP] Creating text post", { locationName });

    // The commit call, as for a photo post: a lost answer is PUBLISH_UNCONFIRMED.
    const createRes = await sendWithFreshToken(socialConnection, deadline, (token) =>
      commitRequest("google_business_profile", () =>
        fetchWithinLimit(
          `https://mybusiness.googleapis.com/v4/${locationName}/localPosts`,
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${token}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify(body),
          },
          budgetedTimeout(DEFAULT_FETCH_TIMEOUT_MS, deadline),
        ),
      ),
    );

    const limited = await classifyRateLimit("google_business_profile", createRes);
    if (limited) throw limited;
    const forbidden = await forbiddenText(createRes);
    const gone = await locationGone(createRes);

    // As the photo post: a 400 names what to check; code and status are kept.
    await assertOk(createRes, {
      code: "GBP_CREATE_POST_FAILED",
      prefix: "Failed to create the Google Business Profile post",
    }).catch((error: Error & { status?: number }) => {
      if (error.status === 400) error.message = GBP_TEXT_REFUSED_TEXT;
      if (forbidden) error.message = forbidden;
      if (gone) error.message = GBP_LOCATION_GONE_TEXT;
      throw error;
    });

    const created = await readCommitBody<{ name?: unknown; state?: unknown } | null>(
      "google_business_profile",
      createRes,
      "json",
    );
    const externalPostId = requireCommitId("google_business_profile", created?.name, "name");

    if (created?.state === "REJECTED") {
      const error = new Error(
        "Google rejected this Business Profile post under its content policy, so it is not shown. Edit the caption and try again.",
      ) as Error & { code: string };
      error.code = "GBP_POST_REJECTED";
      throw error;
    }

    console.log("[GBP] Text post created", { externalPostId, state: created?.state });
    return { externalPostId };
  },

  async refreshToken(
    connection: SocialConnection,
    opts?: { deadline?: number },
  ): Promise<SocialConnection> {
    return refreshGoogleToken(connection, opts);
  },
};

/**
 * The text of a Business Profile post: the caption (with the workspace footer),
 * cut to Google's 1,500 characters at a whole word (R64 platform-clients L1),
 * the same way the composer preview shows it (platformLimits.ts). Empty when
 * there is no caption.
 */
export function computeGbpPostSummary(caption: string): string {
  const { charLimit, ellipsis } = PLATFORM_CAPTION_LIMITS.google_business_profile;
  const text = caption.trim();
  if (charLimit === null || text.length <= charLimit) {
    return text;
  }
  return truncateGraphemesAtWord(text, charLimit, { ellipsis });
}

/**
 * The body of POST .../localPosts for one photo: a STANDARD post ("Update").
 * A post with no caption carries the photo alone (no empty `summary`). A null
 * `photoUrl` is a post without a photo (2026-11-10): no `media` at all.
 */
export function buildLocalPostBody(
  caption: string,
  photoUrl: string | null,
  options?: GoogleBusinessPostMetadata,
): Record<string, unknown> {
  const summary = computeGbpPostSummary(caption);
  const body: Record<string, unknown> = {
    languageCode: "en-US",
    topicType: "STANDARD",
    ...(summary ? { summary } : {}),
    ...(photoUrl !== null ? { media: [{ mediaFormat: "PHOTO", sourceUrl: photoUrl }] } : {}),
  };
  if (!options) return body;

  // 2026-11-10, Google's LocalPost reference: callToAction is ignored for an
  // OFFER (so never sent), and its url must be unset for CALL.
  if (options.button && options.postType !== "offer") {
    body.callToAction = {
      actionType: options.button.type,
      ...(options.button.type !== "CALL" && options.button.url ? { url: options.button.url } : {}),
    };
  }
  if (options.postType === "event" && options.event) {
    const { title, startDate, endDate, startTime, endTime } = options.event;
    body.topicType = "EVENT";
    body.event = { title, schedule: gbpSchedule(startDate, endDate, startTime, endTime) };
  }
  if (options.postType === "offer" && options.offer) {
    const { title, startDate, endDate, couponCode, redeemUrl, terms } = options.offer;
    body.topicType = "OFFER";
    // Google requires `event` (title + schedule) for an OFFER as well.
    body.event = { title, schedule: gbpSchedule(startDate, endDate) };
    const offer = {
      ...(couponCode ? { couponCode } : {}),
      ...(redeemUrl ? { redeemOnlineUrl: redeemUrl } : {}),
      ...(terms ? { termsConditions: terms } : {}),
    };
    if (Object.keys(offer).length > 0) body.offer = offer;
  }
  return body;
}

/**
 * Google's TimeInterval "must contain all fields to be valid", so a missing time
 * becomes the whole day: 00:00 for the start, 23:59 for the end (an offer has
 * no times at all). Dates are YYYY-MM-DD, times HH:MM, already validated
 * (lib/googlePostOptions.ts).
 */
function gbpSchedule(startDate: string, endDate: string, startTime?: string, endTime?: string) {
  const date = (value: string) => {
    const [year, month, day] = value.split("-").map(Number);
    return { year, month, day };
  };
  const time = (value: string) => {
    const [hours, minutes] = value.split(":").map(Number);
    return { hours, minutes, seconds: 0, nanos: 0 };
  };
  return {
    startDate: date(startDate),
    startTime: time(startTime ?? "00:00"),
    endDate: date(endDate),
    endTime: time(endTime ?? "23:59"),
  };
}

/**
 * A photo post's options: the post's own, or, for a post that has none (from
 * before 2026-11-10, or the API), the workspace's default button. Read before
 * the create request is sent, so a failure here is safe to retry.
 *
 * With tracking tags on, a button that links to the workspace website's site is
 * tagged as a Google visit (lib/trackingTags.ts). A post whose own options have
 * no link has nothing to tag, so the workspace is not read for it. For a post
 * with its own button the read is only for the tags, so a failed read counts as
 * the setting off and the post's own button goes out unchanged; the default
 * button still needs the read, and a failure there throws as before.
 */
async function resolvePostOptions(
  ctx: Pick<TextPublishContext, "googleBusinessProfileMetadata" | "socialConnection">,
): Promise<GoogleBusinessPostMetadata | undefined> {
  const own = ctx.googleBusinessProfileMetadata;
  if (own && !own.button?.url) return own;
  const read = prisma.workspace.findUnique({
    where: { id: ctx.socialConnection.workspaceId },
    select: { googleButtonType: true, googleButtonUrl: true, companyWebsite: true, trackWebsiteLinks: true },
  });
  const workspace = own ? await read.catch(() => null) : await read;
  const options = own ?? resolveGooglePostMetadata(undefined, workspace);
  const url = options?.button?.url;
  if (!options?.button || !url || !workspace?.trackWebsiteLinks) return options;
  return { ...options, button: { ...options.button, url: trackedGoogleButtonUrl(url, workspace.companyWebsite) } };
}

/**
 * The location to post to, and the connection (and token) to post with: the
 * same one, or (R26 platform-clients L1) the one refreshed when the store-code
 * lookup's 401 came on a token past its stored expiry (withGoogleTokenRetry:
 * one refresh, one more lookup; nothing is flagged unless that refresh is
 * terminal, which flags the row itself).
 */
async function ensureLocationName(
  socialConnection: SocialConnection,
  deadline?: number,
): Promise<{ locationName: string; connection: SocialConnection; accessToken: string }> {
  const metadata = (socialConnection.metadata as { locationName?: unknown } | null) ?? {};
  const raw = metadata.locationName;

  if (typeof raw !== "string" || !raw.trim()) {
    const error = new Error(
      // R19 publishing L6: the location is chosen in Settings; a member reads the owner's step (publishFailureText).
      "Google Business Profile location is not configured. Choose the Business Profile location in Settings, then retry.",
    ) as Error & { code: string };
    error.code = "GBP_NO_LOCATION_NAME";
    throw error;
  }

  // resolveGbpLocationName handles both a full "accounts/..." resource name
  // (returned as-is) and a Store code from Advanced settings (resolved via the
  // account/location listing). R25: a 401 there flags the row with the tokens sent.
  const renew = (row: SocialConnection) =>
    refreshConnectionToken(row, (current) => refreshGoogleToken(current, { deadline }), { deadline });
  return withGoogleTokenRetry(socialConnection, renew, async (connection) => {
    const accessToken = connection.accessToken ?? "";
    const used = { id: connection.id, accessToken, refreshToken: connection.refreshToken, expiresAt: connection.expiresAt };
    try {
      const locationName = await resolveGbpLocationName(accessToken, raw.trim(), deadline, used);
      return { locationName, connection, accessToken };
    } catch (error) {
      throw lookupForbidden(error) ?? error;
    }
  });
}

/**
 * R27 platform-clients L2: a 403 while the store code is looked up follows the
 * post's 403 rule (googlePublish403, from the reasons gbpLocation.ts keeps):
 * our own setup or quota reads try-later, anything else access; never the
 * post's rules. R37: a 403 whose body couldn't be read (googleBodyUnreadable)
 * says nothing about access, so it reads try-later too. The same error with
 * that text, code and status kept; null for any other failure.
 */
function lookupForbidden(error: unknown): unknown {
  const fields = (error ?? {}) as { code?: unknown; status?: unknown; googleReasons?: unknown; googleBodyUnreadable?: unknown };
  // R28 platform-clients L1: the permission is missing (gbpLocation.ts has
  // flagged the row, so the card shows Reconnect): the reconnect code, never
  // the post's rules.
  if (fields.status === 403 && fields.code === undefined && googleFailureKind(error) === "reconnect") {
    return Object.assign(new Error(GBP_LOOKUP_PERMISSION_TEXT), { code: GBP_RECONNECT_CODE, status: 403, cause: error });
  }
  if (fields.code !== "GBP_ACCOUNTS_LIST_FAILED" || fields.status !== 403 || !(error instanceof Error)) return null;
  const reasons = Array.isArray(fields.googleReasons)
    ? fields.googleReasons.filter((reason): reason is string => typeof reason === "string")
    : [];
  const tryLater =
    googlePublish403("google_business_profile", { reasons, unreadable: fields.googleBodyUnreadable === true }) === "setup";
  error.message = tryLater ? googleSetupRefusedMessage("google_business_profile") : GBP_ACCESS_REFUSED_TEXT;
  return error;
}
