import { Platform, type Prisma } from "@prisma/client";

import { MAX_TRIAL_DAYS } from "@/lib/billing";
import { prisma } from "@/lib/db";
import type { Operator } from "@/lib/operator";
import { utcDateLabel } from "@/lib/usageLimits";
import { clearStripeLink } from "@/server/billing/missingStripeIds";
import { trialEmailClaimsWhere } from "@/server/billing/reminders";
import { disconnectDeletes } from "@/server/connections/disconnectDeletes";
import { connectionsBeingRemoved, revokesAfterRemoval, type RevokeTarget } from "@/server/connections/revokeAtPlatform";

/**
 * What the operator can change on /admin (2026-11-10): a workspace's limit
 * overrides, pause / resume, (21a) exempting it or starting its trial, and
 * (R85-S) disconnecting a platform, and (R92-B) clearing a Stripe link. Each change and its AdminAction record are
 * written in one transaction that first takes the Workspace row lock, so two
 * operators (or two clicks) cannot both see "not paused" and both record a
 * pause. Only the disconnect deletes anything: what the owner's Disconnect does.
 */

export const LIMIT_FIELDS = [
  "limitPostsPerDay",
  "limitXPostsPerMonth",
  "limitYoutubeUploadsPerDay",
  "limitStorageMb",
] as const;

export type LimitField = (typeof LIMIT_FIELDS)[number];
export type LimitChanges = Partial<Record<LimitField, number | null>>;

/** Sane upper bounds; zero is a real limit (it blocks everything). */
export const LIMIT_MAX: Record<LimitField, number> = {
  limitPostsPerDay: 100_000,
  limitXPostsPerMonth: 100_000,
  limitYoutubeUploadsPerDay: 100_000,
  limitStorageMb: 1_000_000,
};

export const PAUSE_REASON_MAX_LENGTH = 300;

type Invalid = { ok: false; error: string };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The limits body: one or more of the four columns, each a whole number in bounds or null. */
export function validateLimitsBody(body: unknown): { ok: true; limits: LimitChanges } | Invalid {
  if (!isPlainObject(body)) return { ok: false, error: "Send the limits as a JSON object." };
  const known = new Set<string>(LIMIT_FIELDS);
  const unknown = Object.keys(body).filter((key) => !known.has(key));
  if (unknown.length > 0) return { ok: false, error: `Unknown field: ${unknown[0]}.` };

  const limits: LimitChanges = {};
  for (const field of LIMIT_FIELDS) {
    if (!(field in body)) continue;
    const value = body[field];
    if (value === null) {
      limits[field] = null;
      continue;
    }
    if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > LIMIT_MAX[field]) {
      return {
        ok: false,
        error: `${field} must be a whole number from 0 to ${LIMIT_MAX[field].toLocaleString("en-US")}, or empty for the default.`,
      };
    }
    limits[field] = value;
  }
  if (Object.keys(limits).length === 0) return { ok: false, error: "No limit to change." };
  return { ok: true, limits };
}

/**
 * Control characters, including line breaks and tabs: the reason is one line
 * of plain text. A run of them becomes one space, the same rule the reason
 * field applies as it is typed (admin-controls.tsx), so the route refuses
 * nothing the field let through (R56 security-billing-2 L1).
 */
const CONTROL_CHARACTER_RUNS = /[\u0000-\u001f\u007f]+/g;

/** The pause body: a reason the workspace's members will read, required. */
export function validatePauseBody(body: unknown): { ok: true; reason: string } | Invalid {
  if (!isPlainObject(body) || typeof body.reason !== "string") {
    return { ok: false, error: "Give a reason. The workspace's members will read it." };
  }
  const reason = body.reason.replace(CONTROL_CHARACTER_RUNS, " ").trim();
  if (!reason) return { ok: false, error: "Give a reason. The workspace's members will read it." };
  if (reason.length > PAUSE_REASON_MAX_LENGTH) {
    return { ok: false, error: `Keep the reason to ${PAUSE_REASON_MAX_LENGTH} characters.` };
  }
  return { ok: true, reason };
}

const PLATFORMS = new Set<string>(Object.values(Platform));

/**
 * The disconnect body: `{ platform, connectionId }`, one of the app's
 * platforms and the connection the page showed (R85-S fix round 1), so only
 * the account the operator saw can be removed.
 */
export function validateDisconnectBody(
  body: unknown,
): { ok: true; platform: Platform; connectionId: string } | Invalid {
  if (!isPlainObject(body) || typeof body.platform !== "string" || !PLATFORMS.has(body.platform)) {
    return { ok: false, error: "Choose a platform to disconnect." };
  }
  if (typeof body.connectionId !== "string" || body.connectionId === "") {
    return { ok: false, error: "Reload this page, then disconnect again." };
  }
  return { ok: true, platform: body.platform as Platform, connectionId: body.connectionId };
}

/** R92-B: the word the operator types to clear a Stripe link, as Disconnect takes the platform's name. */
export const CLEAR_STRIPE_LINK_WORD = "clear";

/** R92-B: `{ confirm: "clear" }`, ignoring case and outer spaces. */
export function validateClearStripeLinkBody(body: unknown): { ok: true } | Invalid {
  if (
    isPlainObject(body) &&
    typeof body.confirm === "string" &&
    body.confirm.trim().toLowerCase() === CLEAR_STRIPE_LINK_WORD
  ) {
    return { ok: true };
  }
  return { ok: false, error: `Type ${CLEAR_STRIPE_LINK_WORD} to confirm.` };
}

const DAY_MS = 24 * 60 * 60 * 1000;
const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * The trial body: `{ trialEndsAt: "YYYY-MM-DD" }`, a UTC date after today's
 * UTC date and at most MAX_TRIAL_DAYS ahead, stored as the end of that UTC day
 * so the trial runs through the date shown. Today is refused: the end of today
 * would not end the trial now, which is what endTrialNow is for. There is no
 * clearing a trial: with no plan and no trial date a workspace is exempt by
 * rule, which is what "Exempt" is for.
 */
export function validateTrialBody(body: unknown, now: Date): { ok: true; trialEndsAt: Date } | Invalid {
  const shape = "Send trialEndsAt as a date (YYYY-MM-DD).";
  if (!isPlainObject(body) || !("trialEndsAt" in body) || Object.keys(body).length !== 1) {
    return { ok: false, error: shape };
  }
  const value = body.trialEndsAt;
  const match = typeof value === "string" ? DATE_ONLY.exec(value) : null;
  if (!match) return { ok: false, error: shape };

  const [year, month, day] = [Number(match[1]), Number(match[2]) - 1, Number(match[3])];
  const start = new Date(Date.UTC(year, month, day));
  if (start.getUTCFullYear() !== year || start.getUTCMonth() !== month || start.getUTCDate() !== day) {
    return { ok: false, error: shape };
  }
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const last = new Date(today + MAX_TRIAL_DAYS * DAY_MS);
  if (start.getTime() <= today) {
    return { ok: false, error: 'Pick a date after today (UTC). To end the trial today, use "End the trial now".' };
  }
  if (start.getTime() > last.getTime()) {
    return {
      ok: false,
      error: `Pick a date at most ${MAX_TRIAL_DAYS} days ahead (${utcDateLabel(last)} or earlier).`,
    };
  }
  return { ok: true, trialEndsAt: new Date(start.getTime() + DAY_MS - 1) };
}

export type ChangeResult =
  | { status: "not_found" }
  | { status: "unchanged" }
  | { status: "changed" };

export type PauseChangeResult =
  | { status: "not_found" }
  | { status: "unchanged" }
  | { status: "changed"; actionId: string; workspaceName: string };

const LOCKED_ROW_SELECT = {
  id: true,
  name: true,
  limitPostsPerDay: true,
  limitXPostsPerMonth: true,
  limitYoutubeUploadsPerDay: true,
  limitStorageMb: true,
  pausedAt: true,
  pausedReason: true,
  billingExempt: true,
  trialEndsAt: true,
} satisfies Prisma.WorkspaceSelect;

type LockedRow = Prisma.WorkspaceGetPayload<{ select: typeof LOCKED_ROW_SELECT }>;

/** Lock the workspace row, read it, and let `change` decide what to write. */
async function withLockedWorkspace<T>(
  workspaceId: string,
  change: (tx: Prisma.TransactionClient, row: LockedRow) => Promise<T>,
): Promise<T | { status: "not_found" }> {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT 1 FROM "Workspace" WHERE "id" = ${workspaceId} FOR UPDATE`;
    const row = await tx.workspace.findUnique({ where: { id: workspaceId }, select: LOCKED_ROW_SELECT });
    if (!row) return { status: "not_found" as const };
    return change(tx, row);
  });
}

function record(
  tx: Prisma.TransactionClient,
  operator: Operator,
  row: LockedRow,
  action: "limits" | "pause" | "resume" | "exempt" | "trial" | "disconnect" | "stripe-unlink",
  detail: { old: Prisma.InputJsonObject; new: Prisma.InputJsonObject },
) {
  return tx.adminAction.create({
    data: {
      operatorUserId: operator.userId,
      operatorEmail: operator.email,
      workspaceId: row.id,
      workspaceName: row.name,
      action,
      detail,
    },
    select: { id: true },
  });
}

/** Set or clear limit overrides. Only the fields that actually change are written and recorded. */
export async function setWorkspaceLimits(args: {
  operator: Operator;
  workspaceId: string;
  limits: LimitChanges;
}): Promise<ChangeResult> {
  return withLockedWorkspace(args.workspaceId, async (tx, row) => {
    const before: LimitChanges = {};
    const after: LimitChanges = {};
    for (const field of LIMIT_FIELDS) {
      const next = args.limits[field];
      if (next === undefined || next === row[field]) continue;
      before[field] = row[field];
      after[field] = next;
    }
    if (Object.keys(after).length === 0) return { status: "unchanged" as const };

    await tx.workspace.update({ where: { id: row.id }, data: after });
    await record(tx, args.operator, row, "limits", { old: before, new: after });
    return { status: "changed" as const };
  });
}

/** Pause with a reason. Pausing a paused workspace changes and records nothing. */
export async function pauseWorkspace(args: {
  operator: Operator;
  workspaceId: string;
  reason: string;
  now: Date;
}): Promise<PauseChangeResult> {
  return withLockedWorkspace(args.workspaceId, async (tx, row) => {
    if (row.pausedAt) return { status: "unchanged" as const };

    await tx.workspace.update({
      where: { id: row.id },
      data: { pausedAt: args.now, pausedReason: args.reason },
    });
    const action = await record(tx, args.operator, row, "pause", {
      old: { pausedAt: null, pausedReason: row.pausedReason },
      new: { pausedAt: args.now.toISOString(), pausedReason: args.reason },
    });
    return { status: "changed" as const, actionId: action.id, workspaceName: row.name };
  });
}

/** Resume. Resuming a workspace that is not paused changes and records nothing. */
export async function resumeWorkspace(args: {
  operator: Operator;
  workspaceId: string;
}): Promise<PauseChangeResult> {
  return withLockedWorkspace(args.workspaceId, async (tx, row) => {
    if (!row.pausedAt) return { status: "unchanged" as const };

    await tx.workspace.update({ where: { id: row.id }, data: { pausedAt: null, pausedReason: null } });
    const action = await record(tx, args.operator, row, "resume", {
      old: { pausedAt: row.pausedAt.toISOString(), pausedReason: row.pausedReason },
      new: { pausedAt: null, pausedReason: null },
    });
    return { status: "changed" as const, actionId: action.id, workspaceName: row.name };
  });
}

/** "Exempt this workspace": sets billingExempt, nothing else. Already exempt records nothing. */
export async function exemptWorkspace(args: { operator: Operator; workspaceId: string }): Promise<ChangeResult> {
  return withLockedWorkspace(args.workspaceId, async (tx, row) => {
    if (row.billingExempt) return { status: "unchanged" as const };

    await tx.workspace.update({ where: { id: row.id }, data: { billingExempt: true } });
    await record(tx, args.operator, row, "exempt", {
      old: { billingExempt: row.billingExempt },
      new: { billingExempt: true },
    });
    return { status: "changed" as const };
  });
}

/**
 * R41 security L2: a new trial date gets its own reminder and ended email
 * (reminders.ts sends only while these are null), set in the same update.
 */
const TRIAL_EMAILS_UNSENT = { trialReminderSentAt: null, trialEndedEmailSentAt: null } as const;

/**
 * R41 lead review: with the markers, the owners' claims on the trial emails
 * go too (every date), in the same transaction, so a date put back (A, B,
 * then A) gets A's emails again instead of keeping B's as the last word.
 */
async function releaseTrialEmailClaims(tx: Prisma.TransactionClient, workspaceId: string): Promise<void> {
  await tx.rateLimitEntry.deleteMany({ where: trialEmailClaimsWhere(workspaceId) });
}

/**
 * "Start or change the trial": billingExempt false and the trial end set
 * (bounds checked by validateTrialBody). The same values again record nothing.
 */
export async function startTrial(args: {
  operator: Operator;
  workspaceId: string;
  trialEndsAt: Date;
}): Promise<ChangeResult> {
  return withLockedWorkspace(args.workspaceId, async (tx, row) => {
    if (!row.billingExempt && row.trialEndsAt?.getTime() === args.trialEndsAt.getTime()) {
      return { status: "unchanged" as const };
    }

    const dateChanged = row.trialEndsAt?.getTime() !== args.trialEndsAt.getTime();
    await tx.workspace.update({
      where: { id: row.id },
      data: { billingExempt: false, trialEndsAt: args.trialEndsAt, ...(dateChanged ? TRIAL_EMAILS_UNSENT : {}) },
    });
    if (dateChanged) await releaseTrialEmailClaims(tx, row.id);
    await record(tx, args.operator, row, "trial", {
      old: { billingExempt: row.billingExempt, trialEndsAt: row.trialEndsAt?.toISOString() ?? null },
      new: { billingExempt: false, trialEndsAt: args.trialEndsAt.toISOString() },
    });
    return { status: "changed" as const };
  });
}

/**
 * "End the trial now": billingExempt false and the trial end at this instant,
 * so the workspace is ended from now (with billing on). A trial that has
 * already ended, on a workspace that is not exempt, changes and records nothing.
 */
export async function endTrialNow(args: { operator: Operator; workspaceId: string; now: Date }): Promise<ChangeResult> {
  return withLockedWorkspace(args.workspaceId, async (tx, row) => {
    if (!row.billingExempt && row.trialEndsAt && row.trialEndsAt.getTime() <= args.now.getTime()) {
      return { status: "unchanged" as const };
    }

    await tx.workspace.update({
      where: { id: row.id },
      data: { billingExempt: false, trialEndsAt: args.now, ...TRIAL_EMAILS_UNSENT },
    });
    await releaseTrialEmailClaims(tx, row.id);
    await record(tx, args.operator, row, "trial", {
      old: { billingExempt: row.billingExempt, trialEndsAt: row.trialEndsAt?.toISOString() ?? null },
      new: { billingExempt: false, trialEndsAt: args.now.toISOString() },
    });
    return { status: "changed" as const };
  });
}

/**
 * R85-S item 4: disconnect a platform for the workspace, deleting what the
 * owner's Disconnect deletes (the connection with its tokens, the numbers read
 * through it, an unfinished account choice), so the operator can honour a
 * deletion request from the person who connected it, who may have no account.
 * Recorded with the deletes; nothing there to delete records nothing.
 *
 * Fix round 1: only the connection the page showed (`connectionId`). Fix
 * round 2: when that delete removes nothing, nothing else is deleted,
 * recorded or emailed (a stale page must not wipe a part-way connect):
 * "unchanged" when the platform has no connection now, "wrong_platform" when
 * the id is this workspace's connection on another platform, else "replaced"
 * (an account connected since).
 *
 * R100-V: "changed" carries the revokes to send once it has committed
 * (revokeAtPlatform.ts), read in this transaction like the owner's Disconnect.
 */
export async function disconnectWorkspacePlatform(args: {
  operator: Operator;
  workspaceId: string;
  platform: Platform;
  connectionId: string;
}): Promise<
  | Exclude<PauseChangeResult, { status: "changed" }>
  | { status: "changed"; actionId: string; workspaceName: string; revokes: RevokeTarget[] }
  | { status: "replaced" | "wrong_platform" }
> {
  return withLockedWorkspace(args.workspaceId, async (tx, row) => {
    const where = { id: args.connectionId, workspaceId: row.id, platform: args.platform };
    const removing = await connectionsBeingRemoved(tx, where);
    const { count } = await tx.socialConnection.deleteMany({ where });
    if (count === 0) {
      const live = await tx.socialConnection.findFirst({
        where: { workspaceId: row.id, platform: args.platform },
        select: { id: true },
      });
      if (!live) return { status: "unchanged" as const };
      const elsewhere = await tx.socialConnection.findFirst({
        where: { id: args.connectionId, workspaceId: row.id },
        select: { id: true },
      });
      return { status: elsewhere ? ("wrong_platform" as const) : ("replaced" as const) };
    }
    // One at a time, as the owner's route runs them in its transaction.
    for (const remove of disconnectDeletes(tx, row.id, args.platform)) await remove;

    const action = await record(tx, args.operator, row, "disconnect", {
      old: { platform: args.platform, connected: true },
      new: { platform: args.platform, connected: false },
    });
    const revokes = await revokesAfterRemoval(tx, removing);
    return { status: "changed" as const, actionId: action.id, workspaceName: row.name, revokes };
  });
}

/** R92-B: what "Clear the Stripe link" reads under the lock, and records as it was. */
const STRIPE_LINK_SELECT = {
  stripeCustomerId: true,
  stripeSubscriptionId: true,
  plan: true,
  planStatus: true,
  currentPeriodEnd: true,
  planEndsAt: true,
  planPaidAt: true,
} satisfies Prisma.WorkspaceSelect;

/**
 * R92-B: "Clear the Stripe link". Stripe ids that name nothing in the account
 * the keys belong to (the sandbox tests, once the live keys are in) make
 * checkout, the portal and deletion refuse. Once the operator has checked the
 * workspace was a test, this clears the ids and the plan columns the webhook
 * wrote from the subscription, keeping the trial date (missingStripeIds.ts),
 * and records every old value, the ids included, so they can be put back by
 * hand. Nothing stored: nothing written or recorded.
 */
export async function clearWorkspaceStripeLink(args: { operator: Operator; workspaceId: string }): Promise<ChangeResult> {
  return withLockedWorkspace(args.workspaceId, async (tx, row) => {
    const stored = await tx.workspace.findUnique({ where: { id: row.id }, select: STRIPE_LINK_SELECT });
    if (!stored || (!stored.stripeCustomerId && !stored.stripeSubscriptionId)) return { status: "unchanged" as const };

    const cleared = await clearStripeLink(tx, {
      workspaceId: row.id,
      customerId: stored.stripeCustomerId,
      subscriptionId: stored.stripeSubscriptionId,
    });
    if (!cleared) return { status: "unchanged" as const };
    const iso = (date: Date | null) => date?.toISOString() ?? null;
    await record(tx, args.operator, row, "stripe-unlink", {
      old: {
        stripeCustomerId: stored.stripeCustomerId,
        stripeSubscriptionId: stored.stripeSubscriptionId,
        plan: stored.plan,
        planStatus: stored.planStatus,
        currentPeriodEnd: iso(stored.currentPeriodEnd),
        planEndsAt: iso(stored.planEndsAt),
        planPaidAt: iso(stored.planPaidAt),
      },
      new: {
        stripeCustomerId: null,
        stripeSubscriptionId: null,
        plan: null,
        planStatus: null,
        currentPeriodEnd: null,
        planEndsAt: null,
        planPaidAt: null,
      },
    });
    return { status: "changed" as const };
  });
}
