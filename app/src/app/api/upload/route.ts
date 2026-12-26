import { handleUpload, type HandleUploadBody } from "@vercel/blob/client";
import { NextResponse } from "next/server";

import { UPLOAD_PATH_REFUSED_MESSAGE, isSignedInUploadKey } from "@/lib/blobKey";
import { coverUploadRefusal, isWorkspaceCoverAddress } from "@/lib/coverBlobPath";
import { invalidJsonBodyResponse, readJsonObject } from "@/lib/http";
import { logger } from "@/lib/logger";
import { UPLOAD_ALLOWED_CONTENT_TYPES } from "@/lib/mediaInput";
import { COVER_IMAGE_MAX_BYTES, COVER_IMAGE_RULE, COVER_IMAGE_TYPES } from "@/lib/videoCover";
import { checkRateLimit } from "@/lib/rateLimit";
import { tooManyTriesResponse } from "@/lib/tooManyTries";
import { limitUncheckedResponse } from "@/lib/limitUnchecked";
import { getWorkspaceContext } from "@/lib/workspace";
import { logoAddressRefusal } from "@/lib/workspaceLogo";
import { accessBlock, accessBlockResponse } from "@/lib/workspaceStatus";
import { MISSING_WORKSPACE_ID_CODE, WORKSPACE_LEFT_CODE, renderedWorkspaceRefusal, sentWorkspaceId } from "@/lib/workspaceChanged";
import { serviceStorageRefusal } from "@/server/usage/storageCeiling";
import { checkStorageLimit } from "@/server/usage/workspaceUsage";

import {
  UPLOAD_COUNTER_UNAVAILABLE_MESSAGE,
  consumeUploadDayBytes,
  declaredUploadSize,
  releaseUploadDayBytes,
  uploadDayAllowance,
} from "./uploadBudget";
import {
  UNCONFIRMED_DAY_LIMIT_MESSAGE,
  clearUploadRefusal,
  dayLimitRefusalMessage,
  readUploadRefusal,
  recordDayLimitRefusal,
  recordUploadRefusal,
} from "./uploadRefusal";
import { signedOutResponse } from "@/lib/signedOutResponse";

/**
 * R2 M1: the only pathnames a signed-in token is signed for: a generateBlobKey
 * upload at the root, or a cover in the active workspace's own covers/ folder.
 * Both are shapes the orphan sweep lists and deletes when nothing refers to
 * them, so no token can park a file where it would never be counted or swept.
 */
function isSignablePathname(pathname: string, workspaceId: string): boolean {
  return isSignedInUploadKey(pathname) || isWorkspaceCoverAddress(pathname, workspaceId);
}

/**
 * GET /api/upload — why the active workspace cannot upload, if it cannot.
 * `upload()` from @vercel/blob/client drops the body of a refused token request
 * and throws a generic error, so Create and the Media page ask here to show the
 * storage sentence instead (lib/uploadFailure.ts).
 */
export async function GET(request: Request): Promise<Response> {
  const context = await getWorkspaceContext();
  if (!context) {
    return signedOutResponse();
  }

  // R32: the page's workspace (every upload path has it through uploadRouteUrl), so a tab left on another one is told to reload, never given this workspace's storage.
  const workspaceRefusal = renderedWorkspaceRefusal(sentWorkspaceId(request), context);
  if (workspaceRefusal) return workspaceRefusal;
  // Why this person's last token was refused (uploadRefusal.ts): one row read,
  // so it is answered before the throttle below. `storageFull: true` too,
  // because a tab opened before this release shows `error` only with it, and
  // such a tab is exactly the one told to reload.
  // R44 pages-a L4: a paused or ended workspace (or, with billing on, an
  // unconfirmed address) is refused by POST before anything is remembered or
  // cleared, so its own sentence is answered here first.
  const block = accessBlock(context);
  if (block) {
    return NextResponse.json({ storageFull: true, refused: true, error: block.message, code: block.code });
  }
  const remembered = await readUploadRefusal(context.user.id);
  if (remembered) {
    return NextResponse.json({ storageFull: true, refused: true, ...remembered });
  }
  // Each call sums the workspace's storage, so it is throttled. Over the limit it
  // answers "not full": the caller then shows the upload's own error.
  const rateLimit = await checkRateLimit({
    userId: context.user.id,
    route: "upload/status",
    limit: 60,
    windowMs: 5 * 60 * 1000,
  });
  if (!rateLimit.allowed) {
    return NextResponse.json({ storageFull: false });
  }
  const refusal = await checkStorageLimit(context.workspace.id);
  return NextResponse.json(refusal ? { storageFull: true, ...refusal } : { storageFull: false });
}

export async function POST(request: Request): Promise<NextResponse> {
  // Before the caller is checked: a request held open must not act on an old answer (lib/bodyBeforeCaller.guard.test.ts).
  const body = await readJsonObject(request);
  // Usage limits (2026-11-10): the active workspace, whose storage the upload uses.
  const context = await getWorkspaceContext();

  if (!context) {
    return signedOutResponse();
  }

  // R31: only for the workspace the page was drawn for (the pages
  // put `?workspaceId=` on handleUploadUrl), so a tab left on another
  // workspace neither counts nor stores a file there. Remembered, as upload()
  // drops this answer's body and the page asks GET why. Before the pause
  // check (lead review) and the reset below, which would forget it.
  const workspaceRefusal = renderedWorkspaceRefusal(
    new URL(request.url).searchParams.get("workspaceId") ?? undefined,
    context,
  );
  if (workspaceRefusal) {
    const { code } = (await workspaceRefusal.clone().json()) as { code?: unknown };
    await recordUploadRefusal(
      context.user.id,
      code === MISSING_WORKSPACE_ID_CODE ? "workspace-missing" : code === WORKSPACE_LEFT_CODE ? "workspace-left" : "workspace-changed",
    );
    return NextResponse.json(await workspaceRefusal.json(), { status: workspaceRefusal.status });
  }

  // Pause (2026-11-10): a paused workspace cannot create or move work.
  const blocked = accessBlockResponse(context);
  if (blocked) return blocked;

  // R3-security L1: forget the last refusal before anything else is decided,
  // so GET explains only this request's refusal (or none), never an older one
  // that the rate limit or a full workspace below would leave in place. After
  // the pause check, which writes nothing.
  await clearUploadRefusal(context.user.id);

  const { user } = context;

  // Cap client upload-token issuance (each call can authorize up to 512MB).
  // 120 per 15 minutes: a post with ten photos takes ten tokens (07c).
  const rateLimit = await checkRateLimit({
    userId: user.id,
    route: "upload",
    limit: 120,
    windowMs: 15 * 60 * 1000,
    failClosed: true,
  });
  if (rateLimit.unavailable) {
    // Remembered like the other refusals: upload() drops this body, and the
    // page asks GET why (a store that is still down just leaves the page's fallback).
    await recordUploadRefusal(user.id, "limit-unchecked");
    return limitUncheckedResponse();
  }
  if (!rateLimit.allowed) {
    // R44 new-customer L5: remembered until the window ends, so the page reads the real wait.
    const retryAfterSeconds = rateLimit.retryAfterSeconds ?? 60;
    await recordUploadRefusal(user.id, "rate-limited", Date.now(), new Date(Date.now() + retryAfterSeconds * 1000));
    return tooManyTriesResponse(rateLimit);
  }

  // Parsed before the try below: a malformed body used to throw straight out
  // of the handler as an unhandled 500. `handleUpload` validates the body's
  // shape itself (an unknown `type` throws into the catch -> 400).
  if (!body) {
    return invalidJsonBodyResponse();
  }

  // R2 M1: the bytes this token request counted against the person's day, given
  // back when signing then fails. The same size is the token's maximum.
  let countedBytes = 0;
  // R105-B fix round 3: when they were counted. Every give-back names this
  // time, so bytes counted just before midnight UTC go back to that day.
  let countedAt = 0;
  // R3-security M1: a cover token is signed for the cover image types and size only.
  let coverToken = false;

  // Usage limits (2026-11-10): no new token once the workspace's media is at or
  // over its storage limit. Checked before the file exists, so one upload can
  // take it over the limit; that is accepted.
  if (body.type === "blob.generate-client-token") {
    // logos/ holds the server's own workspace logos (lib/workspaceLogo.ts):
    // no client token may write there.
    const payload = body.payload as { pathname?: unknown; clientPayload?: unknown } | null | undefined;
    const pathname = payload && typeof payload.pathname === "string" ? payload.pathname : "";
    // Each refusal below is remembered (uploadRefusal.ts) so the page can show
    // its sentence; a file name the app does not make, like a missing size,
    // means a page opened before a release, which a reload fixes. A full
    // workspace is not remembered: GET sums storage and says so itself.
    const logoRefusal = logoAddressRefusal(pathname);
    if (logoRefusal) {
      await recordUploadRefusal(user.id, "out-of-date");
      return NextResponse.json({ error: logoRefusal }, { status: 400 });
    }
    // V1 fix round 1: covers/<workspaceId>/ is that workspace's own; POST
    // /api/posts takes a cover only from the poster's folder.
    const coverRefusal = coverUploadRefusal(pathname, context.workspace.id);
    if (coverRefusal) {
      await recordUploadRefusal(user.id, "out-of-date");
      return NextResponse.json({ error: coverRefusal }, { status: 400 });
    }
    if (!isSignablePathname(pathname, context.workspace.id)) {
      await recordUploadRefusal(user.id, "out-of-date");
      return NextResponse.json({ error: UPLOAD_PATH_REFUSED_MESSAGE }, { status: 400 });
    }
    const declared = declaredUploadSize(payload?.clientPayload);
    if (!declared.ok) {
      await recordUploadRefusal(user.id, declared.reason);
      return NextResponse.json({ error: declared.error }, { status: 400 });
    }
    coverToken = isWorkspaceCoverAddress(pathname, context.workspace.id);
    if (coverToken && declared.size > COVER_IMAGE_MAX_BYTES) {
      await recordUploadRefusal(user.id, "cover-too-large");
      return NextResponse.json({ error: COVER_IMAGE_RULE }, { status: 400 });
    }
    const refusal = await checkStorageLimit(context.workspace.id);
    if (refusal) {
      return NextResponse.json({ error: refusal.error, code: refusal.code }, { status: 403 });
    }
    // R85-A: an unconfirmed account's day is smaller (R105-B: 250 MB), not 20 GB.
    const allowance = await uploadDayAllowance(user, context.workspace.id);
    countedAt = Date.now();
    const day = await consumeUploadDayBytes(user.id, declared.size, countedAt, allowance.limitBytes);
    if (!day.allowed && day.unavailable) {
      // The counter blinked; nothing is used up, and the page's "wait a few
      // minutes" fallback is right, so nothing is remembered.
      return NextResponse.json({ error: UPLOAD_COUNTER_UNAVAILABLE_MESSAGE }, { status: 503 });
    }
    if (!day.allowed) {
      // R62 pages-a-2 L1: worded from what the day had left before this file.
      if (allowance.unconfirmed) {
        await recordUploadRefusal(user.id, "unconfirmed-day-limit");
      } else {
        await recordDayLimitRefusal(user.id, day.leftBytes);
      }
      const error = allowance.unconfirmed ? UNCONFIRMED_DAY_LIMIT_MESSAGE : dayLimitRefusalMessage(day.leftBytes);
      return NextResponse.json(
        { error, retryAfterSeconds: day.retryAfterSeconds },
        { status: 429, headers: { "Retry-After": String(day.retryAfterSeconds ?? 60) } },
      );
    }
    // R105-B: the service's Blob store, shared by every workspace. Checked
    // after the file is in the day counter (the atomic add above), with the
    // total read including it, so requests sent at once see each other.
    const ceiling = await serviceStorageRefusal(context.workspace.id, "signed-in");
    if (ceiling) {
      await releaseUploadDayBytes(user.id, declared.size, countedAt);
      // Remembered: the total may have been under 70% before this file, so
      // GET's own sums could not tell the page why.
      await recordUploadRefusal(user.id, "service-storage-full");
      return NextResponse.json({ error: ceiling.error, code: ceiling.code }, { status: 403 });
    }
    countedBytes = declared.size;
  }

  try {
    const jsonResponse = await handleUpload({
      body: body as unknown as HandleUploadBody,
      request,
      onBeforeGenerateToken: async (pathname, clientPayload) => {
        // Belt and braces: the checks above read the same body fields.
        if (!isSignablePathname(pathname, context.workspace.id)) {
          throw new Error(UPLOAD_PATH_REFUSED_MESSAGE);
        }
        const declared = declaredUploadSize(clientPayload);
        if (!declared.ok || declared.size !== countedBytes) {
          throw new Error(declared.ok ? "The upload's size changed while it was signed." : declared.error);
        }
        // R69: the key ends in the file's name, so only <ms>-<random> (and a cover's folder) is logged.
        logger.info("[Upload] Generating token", {
          key: pathname.match(/^(?:covers\/[^/]+\/)?\d{13}-[a-z0-9]{0,8}/)?.[0],
          userId: user.id,
        });

        return {
          allowedContentTypes: coverToken ? [...COVER_IMAGE_TYPES] : [...UPLOAD_ALLOWED_CONTENT_TYPES],
          // The declared size, at most 512 MB (declaredUploadSize), or the
          // cover limit for a cover: the store refuses a larger file, so what
          // was counted is what can be stored.
          maximumSizeInBytes: coverToken ? Math.min(declared.size, COVER_IMAGE_MAX_BYTES) : declared.size,
          // Red team 2026-12-24: the page chooses the address (only its shape
          // is checked above), so the token itself forbids replacing a file
          // already stored there, as the client upload link's token does.
          allowOverwrite: false,
          tokenPayload: JSON.stringify({
            userId: user.id,
            uploadedAt: new Date().toISOString(),
          }),
        };
      },
    });

    return NextResponse.json(jsonResponse);
  } catch (error) {
    logger.error("[Upload] Error", { error });
    if (countedBytes > 0) await releaseUploadDayBytes(user.id, countedBytes, countedAt);
    return NextResponse.json(
      { error: (error as Error).message },
      { status: 400 },
    );
  }
}
