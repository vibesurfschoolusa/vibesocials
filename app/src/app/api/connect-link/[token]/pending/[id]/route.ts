import type { Platform } from "@prisma/client";
import { after, NextResponse } from "next/server";

import { accountCheckFailedMessage, linkChoiceDifferentAccountMessage } from "@/lib/differentAccount";
import { connectedWasOffered, pendingSignInEndsSoon } from "@/server/connections/choiceOutcome";
import { notifyOwnersOfRefusedConnect } from "@/server/notifications/refusedConnectEmail";
import {
  CONNECT_LINK_CHOICES_PER_HOUR,
  CONNECT_LINK_INACTIVE_MESSAGE,
  CONNECT_LINK_RATE_LIMIT_MESSAGE,
} from "@/lib/connectLink";
import { prisma } from "@/lib/db";
import { invalidJsonBodyResponse, readJsonObject } from "@/lib/http";
import { logger } from "@/lib/logger";
import { cancelFailedText, choiceFailedText, choiceLifeLeftMs } from "@/lib/pendingChoiceText";
import { PLATFORM_LABELS } from "@/lib/platforms";
import { checkRateLimit } from "@/lib/rateLimit";
import { limitUncheckedResponse } from "@/lib/limitUnchecked";
import { requestIp } from "@/lib/uploadLink";
import { clearConnectCookie } from "@/server/connectLink/cookie";
import { findActiveConnectLink, placeTaken, type ActiveConnectLink } from "@/server/connectLink/link";
import {
  connectPendingCandidate,
  deletePendingConnection,
  listPendingCandidates,
  loadPendingConnection,
  type LoadedPendingConnection,
} from "@/server/connections/pendingConnection";
import { notifyOwnersOfClientConnect } from "@/server/notifications/clientConnectEmail";

/**
 * /api/connect-link/[token]/pending/[id] — a connect-link flow that found
 * several accounts, waiting for the visitor to choose one on /c/[token]
 * (2026-11-11). Signed out: the token in the address names the link (rule 2),
 * and the row must be the creator's, in the link's workspace, unexpired AND
 * stamped with this link by the callback wrapper. A choice an owner started
 * in Settings, or another link's, is a 404 here. Answers as the owner's
 * /api/connections/pending/[id]; never a token.
 */

interface RouteContext {
  params: Promise<{ token: string; id: string }>;
}

/**
 * R29 client-journey L3: the choice is gone (expired, or already made, maybe
 * on a press whose answer was lost). Its row is deleted either way, so only
 * the page knows the platform: it passes `?platform=`. When the link offers
 * it and its place is taken, say it is connected; otherwise a sentence true
 * either way that names no button (the row shows Connect, Reconnect or
 * Connected). Only this link's workspace is read, which /c shows anyway.
 */
async function notFound(request: Request, link: ActiveConnectLink): Promise<NextResponse> {
  const hint = new URL(request.url).searchParams.get("platform");
  const platform = link.platforms.find((offered) => offered === hint);
  if (platform && (await placeTaken(link.workspaceId, platform))) return connectedNotFound(platform);
  return NextResponse.json(
    { error: "This choice has ended: it expired, or an account was already chosen. The list below shows what is connected." },
    { status: 404 },
  );
}

/** The choice is over because the platform's place is taken: no buttons to offer. */
function connectedNotFound(platform: Platform): NextResponse {
  return NextResponse.json(
    { error: `${PLATFORM_LABELS[platform]} is connected. There is nothing more to choose here.`, connected: true },
    { status: 404 },
  );
}

/** The error's kind only: a save failure's message can quote its arguments (the tokens). */
function errorKind(error: unknown): { name: string; code?: string } {
  if (!(error instanceof Error)) return { name: "unknown" };
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? { name: error.name, code } : { name: error.name };
}

type Resolved =
  | { ok: true; link: ActiveConnectLink; pending: LoadedPendingConnection }
  | { ok: false; response: NextResponse };

async function resolve(request: Request, context: RouteContext): Promise<Resolved> {
  const limit = await checkRateLimit({
    userId: `ip:${requestIp(request)}`,
    route: "connect-link/pending",
    limit: CONNECT_LINK_CHOICES_PER_HOUR,
    windowMs: 60 * 60 * 1000,
    failClosed: true,
  });
  if (limit.unavailable) return { ok: false, response: limitUncheckedResponse() };
  if (!limit.allowed) {
    return {
      ok: false,
      response: NextResponse.json(
        { error: CONNECT_LINK_RATE_LIMIT_MESSAGE, retryAfterSeconds: limit.retryAfterSeconds },
        { status: 429, headers: { "Retry-After": String(limit.retryAfterSeconds ?? 60) } },
      ),
    };
  }

  const { token, id } = await context.params;
  const link = await findActiveConnectLink(token);
  if (!link) {
    return { ok: false, response: NextResponse.json({ error: CONNECT_LINK_INACTIVE_MESSAGE }, { status: 404 }) };
  }

  const stamp = await prisma.pendingConnection.findUnique({ where: { id }, select: { connectLinkId: true } });
  if (!stamp || stamp.connectLinkId !== link.id) return { ok: false, response: await notFound(request, link) };

  const pending = await loadPendingConnection(id, { workspaceId: link.workspaceId, userId: link.createdById });
  if (!pending) return { ok: false, response: await notFound(request, link) };
  return { ok: true, link, pending };
}

/** GET → `{ platform, candidates: [{ id, name, detail? }] }`. Never tokens. */
export async function GET(request: Request, context: RouteContext) {
  try {
    const resolved = await resolve(request, context);
    if (!resolved.ok) return resolved.response;
    // R33 client-journey L2: a working account arrived meanwhile, so a reload
    // never offers Connect buttons that POST would refuse.
    const { link, pending } = resolved;
    if (await placeTaken(link.workspaceId, pending.platform)) return connectedNotFound(pending.platform);
    return NextResponse.json(
      {
        platform: pending.platform,
        candidates: listPendingCandidates(pending.payload),
        // R42 pages-a L6: as seconds left, so /c's sentences never lean on the visitor's clock.
        lifeLeftSeconds: Math.max(0, Math.floor((choiceLifeLeftMs(pending.expiresAt) ?? 0) / 1000)),
      },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    logger.error("[GET /api/connect-link/pending] Unexpected error", { error: errorKind(error) });
    // R31 follow-up: reloading reads the same choice again; the rows below show each platform's own button.
    return NextResponse.json({ error: "The accounts couldn't be loaded. Reload this page to try again." }, { status: 500 });
  }
}

/** POST { candidateId } → connects that account as the owner's route does, and answers `{ ok: true, platform }`. */
export async function POST(request: Request, context: RouteContext) {
  // R37 client-journey L1 (as the owner's route): nothing is saved before
  // connectPendingCandidate, so a failure up to there says the account wasn't
  // connected; "may have been connected" is only for the save and after it.
  let chosen: { link: ActiveConnectLink; pending: LoadedPendingConnection; candidateId: string };
  try {
    const resolved = await resolve(request, context);
    if (!resolved.ok) return resolved.response;
    const { link, pending } = resolved;

    const body = await readJsonObject(request);
    if (!body) return invalidJsonBodyResponse();
    const { candidateId } = body;
    if (typeof candidateId !== "string" || !candidateId) {
      return NextResponse.json({ error: "candidateId is required." }, { status: 400 });
    }

    // Rule 3, once more before the chosen account is saved. R32 client-journey
    // L2: `connected` tells the page the choice is over, so it ends it and
    // reads its rows again, as for a 404. R33 client-journey L2: the choice is
    // deleted too (a failure is ignored: GET answers the place taken anyway).
    if (await placeTaken(link.workspaceId, pending.platform)) {
      await deletePendingConnection(pending.id).catch((error: unknown) => {
        logger.error("[connect-link] Couldn't delete the refused choice (ignored)", { error: errorKind(error) });
      });
      return NextResponse.json(
        {
          error: `${PLATFORM_LABELS[pending.platform]} is already connected. Ask the person who sent you this link if it should be changed.`,
          connected: true,
        },
        { status: 409 },
      );
    }
    chosen = { link, pending, candidateId };
  } catch (error) {
    logger.error("[POST /api/connect-link/pending] Failed before anything was saved", { error: errorKind(error) });
    return NextResponse.json({ error: choiceFailedText("before_save", "link") }, { status: 500 });
  }

  try {
    const { link, pending, candidateId } = chosen;
    const result = await connectPendingCandidate(pending, candidateId, {
      workspaceId: link.workspaceId,
      userId: link.createdById,
      viaConnectLink: true,
    });
    if (!result.ok && result.reason === "check_failed") {
      return NextResponse.json({ error: accountCheckFailedMessage(result.connectedName) }, { status: 503 });
    }
    if (!result.ok && result.reason === "different_account") {
      // R6 review low 1: the connection stays as it was, and so does the choice.
      // R7 review 3: when the connected one was on the list, choosing it is the way.
      const offered = await connectedWasOffered(pending, link.workspaceId);
      // R7-client-journey L4: the owners are told (once per connection per day;
      // never throws). R8-client-journey L3: only when the client signed in to
      // another account; a wrong pick from a list that had the right one is not
      // news, and the email's "disconnect it" would remove the right account.
      if (!offered) await notifyOwnersOfRefusedConnect({ workspaceId: link.workspaceId, platform: pending.platform });
      return NextResponse.json(
        { error: linkChoiceDifferentAccountMessage(pending.platform, result.connectedName, offered) },
        { status: 409 },
      );
    }
    if (!result.ok) {
      return result.reason === "unknown_candidate"
        ? NextResponse.json({ error: "That account isn't one of the choices." }, { status: 400 })
        : NextResponse.json(
            { error: "Couldn't load that account from the platform. Please try again." },
            { status: 502 },
          );
    }

    // R31 new-customer L3: the account is saved; a failed clean-up must not
    // turn that into "failed". The row ends by itself (and the daily sweep
    // deletes it).
    await deletePendingConnection(pending.id).catch((error: unknown) => {
      logger.error("[connect-link] Couldn't delete the used choice (ignored)", { error: errorKind(error) });
    });
    await prisma.workspaceConnectLink
      .update({ where: { id: link.id }, data: { lastUsedAt: new Date() } })
      .catch((error: unknown) => {
        logger.error("[connect-link] Couldn't record when the link was used (ignored)", {
          connectLinkId: link.id,
          error: errorKind(error),
        });
      });
    // F4: the owner did not make this connect, so they are told (never throws).
    // The choice is deleted above, so a second submit is a 404 and sends nothing.
    // R10-client-journey L2: with whether the sign-in kept its end date.
    // R72: after the response, capped at 5 seconds, so the answer never waits for it.
    const sameEnd = pendingSignInEndsSoon(pending);
    const notice = { workspaceId: link.workspaceId, platform: pending.platform, sameEnd };
    after(() => notifyOwnersOfClientConnect(notice));

    // R7 review 4: /c adds same_end to the success address, as the callback does.
    const response = NextResponse.json(
      sameEnd
        ? { ok: true, platform: pending.platform, sameEnd: true }
        : { ok: true, platform: pending.platform },
    );
    clearConnectCookie(response);
    return response;
  } catch (error) {
    logger.error("[POST /api/connect-link/pending] Unexpected error", { error: errorKind(error) });
    // R31 new-customer L3: the save itself may have gone through.
    return NextResponse.json({ error: choiceFailedText("after_save", "link") }, { status: 500 });
  }
}

/** DELETE → Cancel: drops the waiting choice. */
export async function DELETE(request: Request, context: RouteContext) {
  // R42 pages-a L6: what is known of the choice when Cancel fails, so the sentence says when it really ends.
  let known: Extract<Resolved, { ok: true }> | null = null;
  try {
    const resolved = await resolve(request, context);
    if (!resolved.ok) return resolved.response;
    known = resolved;
    await deletePendingConnection(resolved.pending.id);
    const response = NextResponse.json({ ok: true });
    clearConnectCookie(response);
    return response;
  } catch (error) {
    logger.error("[DELETE /api/connect-link/pending] Unexpected error", { error: errorKind(error) });
    const hint = new URL(request.url).searchParams.get("platform");
    const platform = known?.pending.platform ?? (hint && Object.hasOwn(PLATFORM_LABELS, hint) ? (hint as Platform) : null);
    const label = platform ? PLATFORM_LABELS[platform] : null;
    return NextResponse.json(
      { error: cancelFailedText("link", known ? choiceLifeLeftMs(known.pending.expiresAt) : null, label) },
      { status: 500 },
    );
  }
}
