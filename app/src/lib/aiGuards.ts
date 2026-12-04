import { NextResponse } from "next/server";

import { BILLING_FIELDS_SELECT } from "@/lib/billing";
import { prisma } from "@/lib/db";
import { logger } from "@/lib/logger";
import { isOperatorUser } from "@/lib/operator";
import { checkRateLimit } from "@/lib/rateLimit";
import { PRODUCT_NAME } from "@/lib/siteInfo";
import { personLabel } from "@/lib/usageLimits";
import { notifyOperatorAfterResponse } from "@/server/notifications/operatorNotice";
import { serviceCapApplies } from "@/server/usage/usageLog";

/**
 * Shared guards for the three LLM-backed routes (posts/auto-caption,
 * posts/enhance-caption, reviews/draft-response).
 *
 * 2026-11-01 scale audit (W6): those routes accepted unbounded prompt fields,
 * were limited per user only, and called a reasoning model with no timeout.
 * Order in every route: auth -> `findOverlongAiField` -> the existing per-user
 * limit -> `checkWorkspaceAiQuota` -> the provider call.
 */

/** Character caps for prompt fields, plus the per-workspace daily call budget. */
export const AI_LIMITS = {
  /**
   * Kept at 2,200 for auto-caption's photo address (blobUrl), which shares it.
   * R61 pages-a-4 L1: enhance-caption no longer reads it; a caption sent to
   * Improve or Adapt is held to MAX_CAPTION_CHARS (lib/captionLimits.ts), as
   * the page's own counter is.
   */
  caption: 2200,
  /** Short enum-like values: platform, language, tone, star rating, mime type. */
  shortField: 40,
  /** A customer review's text. Google reviews run to about 4,096 characters. */
  reviewComment: 5000,
  /** Person and business names. */
  name: 200,
  /** AI calls one workspace may make per 24 h, shared by all three routes. */
  workspaceDailyCalls: 200,
  /**
   * R5-security M1: AI calls per 24 h across all the workspaces one person
   * owns, so making workspaces does not make AI calls. Two full workspaces'
   * worth: an agency writing and improving captions for several clients a day
   * stays well under it.
   */
  ownerDailyCalls: 400,
  /**
   * R85-A: the owner budget of an account whose email is not confirmed, in a
   * workspace the post pools count, so a throwaway sign-up can't spend the
   * operator's AI bill. Fix round 3: confirmed accounts have the full budget
   * from their first day (an agency's first day is Add many with AI captions).
   */
  unconfirmedOwnerDailyCalls: 20,
  /** R85-A: AI calls a UTC day of all the workspaces whose owners are all unconfirmed, together. */
  unconfirmedPoolDailyCalls: 300,
} as const;

/** The provider call is abandoned after this long (-> 504 AI_TIMEOUT). */
export const AI_PROVIDER_TIMEOUT_MS = 20_000;

const WORKSPACE_QUOTA_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * Returns the first field whose string value is longer than its `max`, or null
 * when everything fits. Non-strings are ignored: existing type validation owns
 * them (and routes only ever interpolate string values into a prompt).
 */
export function findOverlongAiField(
  fields: Array<{ field: string; value: unknown; max: number }>,
): { field: string; max: number } | null {
  for (const { field, value, max } of fields) {
    if (typeof value === "string" && value.length > max) {
      return { field, max };
    }
  }
  return null;
}

/**
 * R46 pages-a L1 (second half): what each field a person types is called in
 * the refusal, and the step that works next. Create shows the sentence word
 * for word, so it never names a field the way the code does.
 */
const AI_FIELD_WORDS: Record<string, { what: string; step: string }> = {
  caption: { what: "This caption", step: "Your caption is unchanged. Shorten it, or edit it yourself." },
  comment: { what: "This review", step: "Write the reply yourself." },
  reviewerName: { what: "The reviewer's name", step: "Write the reply yourself." },
  businessName: { what: "The business name", step: "Write the reply yourself." },
  tone: { what: "The tone", step: "Shorten it, then try again." },
  language: { what: "The language", step: "Shorten it, then try again." },
  blobUrl: { what: "This photo's address", step: "Write the caption yourself, or upload the photo again." },
};

/** The refusal for a field nobody types (platform, mime type, star rating): only a changed page sends one. */
const AI_REQUEST_TOO_LONG = "The AI couldn't take this request: part of it is too long. Reload the page, then try again.";

/** The one sentence for a field `findOverlongAiField` flagged. */
export function aiInputTooLongMessage(field: string, max: number): string {
  const words = Object.hasOwn(AI_FIELD_WORDS, field) ? AI_FIELD_WORDS[field] : undefined;
  if (!words) return AI_REQUEST_TOO_LONG;
  return `${words.what} is too long for the AI (${max.toLocaleString("en-US")} characters at most). ${words.step}`;
}

/** `400 { code: "AI_INPUT_TOO_LONG", error }` for a field `findOverlongAiField` flagged. */
export function aiInputTooLongResponse(overlong: { field: string; max: number }): NextResponse {
  return NextResponse.json(
    {
      code: "AI_INPUT_TOO_LONG",
      error: aiInputTooLongMessage(overlong.field, overlong.max),
    },
    { status: 400 },
  );
}

/** Which budget refused: the workspace's, one of its owners' across their workspaces, or the unconfirmed accounts' shared pool. */
export type AiBudget = "workspace" | "owner" | "unconfirmed-accounts";

/**
 * R56 pages-a-4 L3: the owner whose budget refused, read from the workspace's
 * own owners (never the request), and every owner's id, so the sentence can
 * say "You" to them and name them to a co-owner.
 */
export type AiSpentOwner = {
  userId: string;
  name: string | null;
  email: string;
  ownerUserIds: string[];
  /** R85-A: the owners whose email is not confirmed (on the small allowance); absent when none is. */
  unconfirmedOwnerIds?: string[];
};

/** `unavailable`: a counter store that couldn't answer (fail closed); the caller answers limitUncheckedResponse. */
export type AiQuotaResult = {
  allowed: boolean;
  retryAfterSeconds?: number;
  budget?: AiBudget;
  spentOwner?: AiSpentOwner;
  unavailable?: true;
};

type BudgetCounter = { userId: string; route: string; limit: number; budget: AiBudget; owner?: AiSpentOwner };

/** The refusal for a spent counter; an owner's carries which owner it is. */
function refusalFor(counter: BudgetCounter, retryAfterSeconds: number | undefined): AiQuotaResult {
  return {
    allowed: false,
    retryAfterSeconds,
    budget: counter.budget,
    ...(counter.owner ? { spentOwner: counter.owner } : {}),
  };
}

/**
 * The counter key checkRateLimit uses for a window of WORKSPACE_QUOTA_WINDOW_MS
 * (`<userId>:<route>:<bucket>`, src/lib/rateLimit.ts). Read here only to look
 * before spending; spending still goes through checkRateLimit.
 */
function counterKey(counter: BudgetCounter, now: number): string {
  return `${counter.userId}:${counter.route}:${Math.floor(now / WORKSPACE_QUOTA_WINDOW_MS)}`;
}

/**
 * R6-security L3: the first budget already spent, read before any is counted,
 * so a refused call spends none of them. A failed read returns null and the
 * spending below decides (it fails closed).
 */
async function firstSpentBudget(counters: BudgetCounter[], now: number): Promise<AiQuotaResult | null> {
  try {
    const keys = counters.map((counter) => counterKey(counter, now));
    const rows = await prisma.rateLimitEntry.findMany({ where: { key: { in: keys } }, select: { key: true, count: true } });
    const counts = new Map(rows.map((row) => [row.key, row.count]));
    const spent = counters.find((counter, index) => (counts.get(keys[index]) ?? 0) >= counter.limit);
    if (!spent) return null;
    const resetAt = (Math.floor(now / WORKSPACE_QUOTA_WINDOW_MS) + 1) * WORKSPACE_QUOTA_WINDOW_MS;
    return refusalFor(spent, Math.max(1, Math.ceil((resetAt - now) / 1000)));
  } catch (error) {
    logger.warn("[ai] Couldn't read the AI budgets before spending; spending decides", {
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/**
 * Counts one AI call against the workspace's daily budget and against each of
 * its owners' budgets across all their workspaces (R5-security M1). Shared
 * across all three routes (one key per workspace and per owner, not per route)
 * so nobody can multiply a budget by spreading calls over the routes, members
 * or workspaces. R6-security L3: every budget is read first, and a call one
 * of them refuses spends none; then each is counted. The counters fail
 * closed - a limiter outage must not open unlimited LLM spend. A failed owner
 * lookup leaves the workspace's budget in charge: it reads the same database,
 * so in an outage it refuses too. The operator's workspaces have no owner
 * budget. A refusal names its budget, for aiWorkspaceLimitResponse.
 */
export async function checkWorkspaceAiQuota(workspaceId: string): Promise<AiQuotaResult> {
  const counters: BudgetCounter[] = [
    {
      userId: `ai:workspace:${workspaceId}`,
      route: "ai/workspace-daily",
      limit: AI_LIMITS.workspaceDailyCalls,
      budget: "workspace",
    },
  ];

  try {
    const now = new Date();
    const owners = await prisma.workspaceMember.findMany({
      where: { workspaceId, role: "owner" },
      select: { userId: true, user: { select: { email: true, emailVerifiedAt: true, name: true, createdAt: true } } },
    });
    if (!owners.some((owner) => isOperatorUser(owner.user))) {
      const ownerUserIds = owners.map((owner) => owner.userId);
      // R85-A: owners whose email is not confirmed get the small allowance
      // where the post pools apply, so not in a grandfathered or paying
      // workspace (serviceCapApplies). A plan that can't be read counts as
      // none: the smaller allowance, never more.
      const fields =
        (await prisma.workspace
          .findUnique({ where: { id: workspaceId }, select: BILLING_FIELDS_SELECT })
          .catch((error: unknown) => {
            logger.warn("[ai] Couldn't read the workspace's plan; unconfirmed owners get the small allowance", {
              error: error instanceof Error ? error.message : String(error),
              workspaceId,
            });
            return null;
          })) ?? {};
      const unconfirmed = new Set(
        serviceCapApplies(fields, false, now)
          ? owners.filter((owner) => !owner.user.emailVerifiedAt).map((owner) => owner.userId)
          : [],
      );
      const unconfirmedOwnerIds = unconfirmed.size > 0 ? { unconfirmedOwnerIds: [...unconfirmed] } : {};
      const spentOwner = (owner: (typeof owners)[number]): AiSpentOwner => ({
        userId: owner.userId,
        name: owner.user.name ?? null,
        email: owner.user.email,
        ownerUserIds,
        ...unconfirmedOwnerIds,
      });
      for (const owner of owners) {
        counters.push({
          userId: `ai:owner:${owner.userId}`,
          route: "ai/owner-daily",
          limit: unconfirmed.has(owner.userId) ? AI_LIMITS.unconfirmedOwnerDailyCalls : AI_LIMITS.ownerDailyCalls,
          budget: "owner",
          owner: spentOwner(owner),
        });
      }
      // A workspace none of whose owners has confirmed their email draws on
      // the unconfirmed accounts' shared pool.
      if (owners.length > 0 && owners.every((owner) => unconfirmed.has(owner.userId))) {
        counters.push({
          userId: "ai:unconfirmed-accounts",
          route: "ai/unconfirmed-pool",
          limit: AI_LIMITS.unconfirmedPoolDailyCalls,
          budget: "unconfirmed-accounts",
          owner: spentOwner(owners[0]),
        });
      }
    }
  } catch (error) {
    logger.error("[ai] Couldn't read the workspace's owners for their AI budget; the workspace budget applies", {
      error,
      workspaceId,
    });
  }

  const spent = await firstSpentBudget(counters, Date.now());
  if (spent) return await toldOfSpentPool(spent);

  for (const counter of counters) {
    const result = await checkRateLimit({
      userId: counter.userId,
      route: counter.route,
      limit: counter.limit,
      windowMs: WORKSPACE_QUOTA_WINDOW_MS,
      failClosed: true,
    });
    if (!result.allowed) return await toldOfSpentPool({ ...result, ...refusalFor(counter, result.retryAfterSeconds) });
  }
  return { allowed: true };
}

/**
 * R85-A: a refusal by the unconfirmed accounts' pool tells the operator (at
 * most once an hour, notifyOperatorAfterResponse): many unconfirmed accounts
 * using AI at once may be abuse. Never throws.
 */
async function toldOfSpentPool(result: AiQuotaResult): Promise<AiQuotaResult> {
  if (result.budget === "unconfirmed-accounts" && !result.unavailable) {
    await notifyOperatorAfterResponse("ai-new-pool", "Unconfirmed accounts used up today's shared AI limit", [
      `Accounts whose email address is not confirmed have made ${AI_LIMITS.unconfirmedPoolDailyCalls} AI calls today together; their AI is refused until 00:00 UTC.`,
      "Many unconfirmed accounts using AI at once can be abuse: look at the newest accounts in /admin. The numbers are AI_LIMITS in app/src/lib/aiGuards.ts.",
    ]);
  }
  return result;
}

/**
 * R45 pages-a L4: when the spent budget resets. The budgets are counted per UTC
 * day, so "tomorrow" was untrue for most readers; the wait is rounded up, so
 * trying again when it says never fails.
 */
function aiLimitResetsText(retryAfterSeconds: number | undefined): string {
  if (retryAfterSeconds === undefined || !Number.isFinite(retryAfterSeconds) || retryAfterSeconds <= 0) {
    return "It resets at midnight UTC.";
  }
  const minutes = Math.ceil(retryAfterSeconds / 60);
  if (minutes <= 1) return "It resets in a minute.";
  if (minutes < 60) return `It resets in ${minutes} minutes.`;
  const hours = Math.ceil(retryAfterSeconds / 3600);
  return hours === 1 ? "It resets in 1 hour." : `It resets in ${hours} hours.`;
}

/**
 * Whose budget is spent. R56 pages-a-4 L3: as the per-person post limit
 * (R7 point 6, R8-pages L3), "You" to the spent owner, and their name to
 * anyone else in a co-owned workspace, so a co-owner who used none isn't
 * told the owner is spent.
 */
function aiLimitReason(budget: AiBudget, spentOwner: AiSpentOwner | undefined, readerUserId: string | undefined): string {
  if (budget === "unconfirmed-accounts") return unconfirmedPoolReason(spentOwner, readerUserId);
  if (budget === "owner" && spentOwner?.unconfirmedOwnerIds?.includes(spentOwner.userId)) {
    return unconfirmedOwnerReason(spentOwner, readerUserId);
  }
  if (budget !== "owner") return "This workspace has reached today's AI limit.";
  if (spentOwner && readerUserId === spentOwner.userId) {
    return "You have reached today's AI limit across the workspaces you own.";
  }
  if (spentOwner && spentOwner.ownerUserIds.length > 1) {
    const readerIsOwner = readerUserId !== undefined && spentOwner.ownerUserIds.includes(readerUserId);
    const name = personLabel(spentOwner, readerIsOwner);
    return `${name}, an owner of this workspace, has reached today's AI limit across the workspaces they own.`;
  }
  return "This workspace's owner has reached today's AI limit across all the workspaces they own.";
}

/** R85-A: what an unconfirmed owner can do to use more AI today. */
const CONFIRM_FOR_MORE_AI = "Confirm your email address to use more AI today.";

/** R85-A: an unconfirmed owner's budget (AI_LIMITS.unconfirmedOwnerDailyCalls) is spent. */
function unconfirmedOwnerReason(spentOwner: AiSpentOwner, readerUserId: string | undefined): string {
  const limit = `today's AI limit for an account whose email address is not confirmed (${AI_LIMITS.unconfirmedOwnerDailyCalls})`;
  if (readerUserId === spentOwner.userId) return `You have reached ${limit}. ${CONFIRM_FOR_MORE_AI}`;
  const readerIsOwner = readerUserId !== undefined && spentOwner.ownerUserIds.includes(readerUserId);
  const who =
    spentOwner.ownerUserIds.length > 1
      ? `${personLabel(spentOwner, readerIsOwner)}, an owner of this workspace,`
      : "This workspace's owner";
  return `${who} has reached ${limit}. Once they confirm their email address, more AI is available today.`;
}

/** R85-A: the unconfirmed accounts' shared pool is spent; an unconfirmed owner reading it is told the step. */
function unconfirmedPoolReason(spentOwner: AiSpentOwner | undefined, readerUserId: string | undefined): string {
  const pool = `${PRODUCT_NAME} has reached today's AI limit shared by accounts whose email address is not confirmed.`;
  const readerUnconfirmed = readerUserId !== undefined && spentOwner?.unconfirmedOwnerIds?.includes(readerUserId);
  return readerUnconfirmed ? `${pool} ${CONFIRM_FOR_MORE_AI}` : pool;
}

/** `429 { code: "AI_WORKSPACE_DAILY_LIMIT", budget, error, retryAfterSeconds }` + `Retry-After`. */
export function aiWorkspaceLimitResponse(
  retryAfterSeconds?: number,
  budget: AiBudget = "workspace",
  spentOwner?: AiSpentOwner,
  readerUserId?: string,
): NextResponse {
  const reason = aiLimitReason(budget, spentOwner, readerUserId);
  return NextResponse.json(
    {
      code: "AI_WORKSPACE_DAILY_LIMIT",
      budget,
      error: `${reason} ${aiLimitResetsText(retryAfterSeconds)}`,
      retryAfterSeconds,
    },
    {
      status: 429,
      headers: { "Retry-After": String(retryAfterSeconds ?? 1) },
    },
  );
}

/**
 * True for the error a fetch (or a read of its body) throws when its
 * `AbortSignal.timeout(AI_PROVIDER_TIMEOUT_MS)` fires (`TimeoutError`) or the
 * signal is aborted by hand (`AbortError`).
 */
export function isAiTimeoutError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }
  const name = (error as { name?: unknown }).name;
  return name === "TimeoutError" || name === "AbortError";
}

/** `504 { code: "AI_TIMEOUT", error }`. */
export function aiTimeoutResponse(): NextResponse {
  return NextResponse.json(
    { error: "The AI service took too long. Try again.", code: "AI_TIMEOUT" },
    { status: 504 },
  );
}
