import type { PrismaClient, User, Workspace, WorkspaceRole } from "@prisma/client";
import { cookies } from "next/headers";
import { NextResponse } from "next/server";

import { getCurrentUser } from "./auth";
import { newWorkspaceBillingData, type TrialClient } from "@/server/billing/newWorkspaceTrial";

import { billingEnabled } from "./billing";
import { prisma } from "./db";
import { signedOutResponse } from "./signedOutResponse";
import { truncateUtf16AtWord } from "./truncate";
import { ROLE_CHANGED_MESSAGE } from "./workspaceChanged";
import { withOperatorOwnership } from "./workspaceStatus";

/**
 * httpOnly cookie holding the active workspace id (design doc §1). Written by
 * `POST /api/workspaces/switch` (Task 3+) — read-only here.
 */
export const ACTIVE_WORKSPACE_COOKIE = "vs_active_workspace";

export interface WorkspaceContext {
  user: User;
  workspace: Pick<
    Workspace,
    | "id"
    | "name"
    | "companyWebsite"
    | "defaultHashtags"
    | "requireApproval"
    | "googleButtonType"
    | "googleButtonUrl"
    | "youtubePrivacyDefault"
    | "businessFacts"
    | "brandVoice"
    | "brandVoiceExamples"
    | "trackWebsiteLinks"
    | "websiteLine"
    | "pausedAt"
    | "pausedReason"
  > &
    // 21a: present only with billing on, for workspaceBlock and the Plan section.
    Partial<
      Pick<Workspace, "billingExempt" | "plan" | "planStatus" | "trialEndsAt" | "currentPeriodEnd" | "planPaidAt">
    > & {
      /** R93-F: set only when an operator is among the owners of a workspace that would otherwise be ended. */
      operatorOwned?: boolean;
    };
  role: WorkspaceRole;
  /**
   * R88-N: the active-workspace cookie's workspace, when it is no longer one of
   * this person's (they were removed, or it was deleted) and the context fell
   * back to their own. Absent otherwise. renderedWorkspaceRefusal reads it so a
   * page drawn for that workspace is told so, not "you switched in another tab".
   */
  noLongerMemberOf?: string;
}

/**
 * Total members in a workspace — gates the `createdBy` attribution display in
 * GET /api/posts (design §7).
 *
 * 2026-11-01 scale audit (W3): this used to be `WorkspaceContext.memberCount`,
 * counted on EVERY `getWorkspaceContext()` call although only that one route
 * reads it. Now an explicit, on-demand query.
 */
export async function getWorkspaceMemberCount(workspaceId: string): Promise<number> {
  return prisma.workspaceMember.count({ where: { workspaceId } });
}

/**
 * Minimal Prisma surface `provisionPersonalWorkspace` needs: just the two
 * `create` calls it makes, not the full `WorkspaceDelegate`/
 * `WorkspaceMemberDelegate` interfaces (`Pick<PrismaClient, "workspace" |
 * "workspaceMember">` would pull in every method — findUnique, findMany,
 * etc.). Pragmatic choice (Task 2 brief): narrower is easier to satisfy for
 * both real callers (the top-level `prisma` singleton and a
 * `$transaction(async (tx) => ...)` callback's `tx` both structurally
 * qualify) AND this repo's test convention of mocking a `tx` as a plain
 * object exposing only the methods actually invoked (mirrors
 * posting.test.ts's `$transaction` mock).
 */
export type PrismaClientLike = {
  workspace: { create: PrismaClient["workspace"]["create"] };
  workspaceMember: { create: PrismaClient["workspaceMember"]["create"] };
  // 21a: read and written for the creator's trial, only with billing on. Every
  // real caller passes prisma or a transaction's tx, which have it.
  user?: TrialClient["user"];
};

/** 21a: the new workspace's billing columns: nothing with billing off. */
async function billingDataFor(tx: PrismaClientLike, userId: string): Promise<Record<string, unknown>> {
  if (!billingEnabled()) return {};
  if (!tx.user) throw new Error("provisionPersonalWorkspace: billing is on, so the client needs its user delegate");
  return newWorkspaceBillingData({ user: tx.user }, userId, new Date());
}

/**
 * Thrown by {@link getWorkspaceContext} when `opts.requireRole` isn't met.
 * API routes catch this and map it to `403 { error: ROLE_CHANGED_MESSAGE }`
 * (design §3). R66 pages-a-2 L1: members never see owner controls, so whoever
 * meets this had a page drawn for an owner; the sentence says to reload.
 */
export class WorkspaceForbiddenError extends Error {
  constructor(message = ROLE_CHANGED_MESSAGE) {
    super(message);
    this.name = "WorkspaceForbiddenError";
  }
}

/**
 * PURE resolver for "which membership is active" (design §1):
 *   1. the `vs_active_workspace` cookie value, if it matches a membership
 *   2. else the oldest OWNED membership (earliest `createdAt`)
 *   3. else the oldest membership of any role
 *   4. no memberships at all -> `null`
 *
 * Takes plain data (no DB/cookie access) so it's table-driven-testable in
 * isolation; {@link getWorkspaceContext} supplies both from request state.
 */
export function resolveActiveMembershipId(
  memberships: Array<{ workspaceId: string; role: WorkspaceRole; createdAt: Date }>,
  cookieValue: string | undefined,
): string | null {
  if (memberships.length === 0) {
    return null;
  }

  if (cookieValue) {
    const matched = memberships.find((membership) => membership.workspaceId === cookieValue);
    if (matched) {
      return matched.workspaceId;
    }
  }

  const owned = memberships.filter((membership) => membership.role === "owner");
  const pool = owned.length > 0 ? owned : memberships;

  return pool.reduce((oldest, current) =>
    current.createdAt < oldest.createdAt ? current : oldest,
  ).workspaceId;
}

/**
 * Name rule mirrors the backfill migration exactly — see
 * prisma/migrations/20260712000000_team_workspaces/migration.sql:
 * `COALESCE(NULLIF(name, ''), split_part(email, '@', 1)) || '''s workspace'`.
 */
function personalWorkspaceName(user: Pick<User, "name" | "email">): string {
  const base = user.name && user.name !== "" ? user.name : user.email.split("@")[0];
  // R70 second reader: a local part can be 64 characters and a Google name has
  // no cap, but every rename refuses a name over 60 (WORKSPACE_NAME_MAX_LENGTH),
  // so the base is cut, at a word and never inside a character, to fit with the suffix.
  // Review low: one character cluster longer than the room (stacked combining
  // marks) leaves no whole grapheme to keep; the address's own name is used
  // then, and a plain name when that is unusable too, so it is never empty.
  const room = WORKSPACE_NAME_CAP - PERSONAL_SUFFIX.length;
  const kept = truncateUtf16AtWord(base, room) || truncateUtf16AtWord(user.email.split("@")[0], room);
  return kept !== "" ? `${kept}${PERSONAL_SUFFIX}` : FALLBACK_WORKSPACE_NAME;
}

const FALLBACK_WORKSPACE_NAME = "My workspace";

/** The workspace name cap every create and rename route keeps (api/workspaces, api/workspaces/active). */
const WORKSPACE_NAME_CAP = 60;
const PERSONAL_SUFFIX = "'s workspace";

/**
 * Creates a personal workspace + owner membership for `user` (design §2).
 * Callers supply the Prisma client — pass a `$transaction` callback's `tx` so
 * both writes commit atomically with whatever else the caller is doing (the
 * register route's User row, or {@link getWorkspaceContext}'s self-heal).
 */
export async function provisionPersonalWorkspace(
  tx: PrismaClientLike,
  user: Pick<User, "id" | "name" | "email">,
): Promise<{ workspaceId: string }> {
  const workspace = await tx.workspace.create({
    data: {
      name: personalWorkspaceName(user),
      // 21a: the creator's trial (or an operator's exemption) with billing on; nothing with it off.
      ...(await billingDataFor(tx, user.id)),
    },
  });

  await tx.workspaceMember.create({
    data: {
      workspaceId: workspace.id,
      userId: user.id,
      role: "owner",
    },
  });

  return { workspaceId: workspace.id };
}

/**
 * Shared provisioning core behind {@link resolveWorkspaceForUser} and
 * {@link getWorkspaceContext}'s self-heal: returns the user's personal
 * (oldest-owned) workspace id, creating workspace + owner membership when
 * none exists.
 *
 * CONCURRENCY (review fix, Task 2 round 1 — TOCTOU): two concurrent
 * first-touch requests for a zero-membership user (parallel API calls on one
 * page load) would otherwise BOTH pass the "no membership" check and
 * provision twice; the oldest-owned tie-break would then permanently strand
 * whatever the losing request wrote into its workspace. The provisioning
 * transaction therefore takes a Postgres TRANSACTION-SCOPED advisory lock
 * keyed per user (`pg_advisory_xact_lock` — auto-released at commit/rollback,
 * so no unlock bookkeeping and no leak on error) and RE-CHECKS membership
 * INSIDE the lock: the race loser blocks on the lock until the winner
 * commits, then sees the winner's membership and adopts it instead of
 * provisioning a second workspace.
 */
async function ensurePersonalWorkspace(userId: string): Promise<string> {
  // Fast path — no transaction, no lock: after a user's very first touch,
  // every call finds the existing owned membership here.
  const owned = await prisma.workspaceMember.findFirst({
    where: { userId, role: "owner" },
    orderBy: { createdAt: "asc" },
  });

  if (owned) {
    return owned.workspaceId;
  }

  return prisma.$transaction(async (tx) => {
    // Serialize provisioning per user. hashtext() folds the string key into
    // the advisory-lock integer space; xact-scoped, so the lock releases when
    // this transaction ends (commit OR rollback).
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`ws-provision:${userId}`}))`;

    // Re-check INSIDE the lock: a concurrent request may have provisioned
    // while we waited on the lock. If so, adopt the winner's workspace.
    const existing = await tx.workspaceMember.findFirst({
      where: { userId, role: "owner" },
      orderBy: { createdAt: "asc" },
    });
    if (existing) {
      return existing.workspaceId;
    }

    const user = await tx.user.findUnique({ where: { id: userId } });
    if (!user) {
      throw new Error(`ensurePersonalWorkspace: no such user "${userId}"`);
    }

    const { workspaceId } = await provisionPersonalWorkspace(tx, user);
    return workspaceId;
  });
}

/**
 * Resolves `userId`'s personal (oldest-owned) workspace id, lazily
 * provisioning one if the user somehow has none yet — the same
 * advisory-locked core {@link getWorkspaceContext}'s self-heal uses (see
 * {@link ensurePersonalWorkspace}).
 *
 * HISTORY: introduced as an interim bridge so pre-workspaces call sites
 * (OAuth callbacks, posts/media routes) could compile against the
 * workspace-scoped schema before each was migrated to resolve a real request
 * context. Every such call site carried a marker comment pointing back here;
 * Task 6 removed the last of them (the 7 OAuth callbacks — they now resolve
 * `workspaceId` from the signed OAuth state instead), so this function has no
 * production callers as of Task 6.
 *
 * Kept (not deleted) as a documented utility: still the right tool wherever
 * only a userId — not a request context — is available, e.g. a future
 * background job or one-off script that needs "this user's personal
 * workspace" without a cookie/session to resolve an ACTIVE workspace from.
 */
export async function resolveWorkspaceForUser(userId: string): Promise<string> {
  return ensurePersonalWorkspace(userId);
}

/**
 * Resolves the caller's active workspace context (design §3): session user
 * -> memberships -> active membership (cookie hint, else personal). Returns
 * `null` when unauthenticated. Self-heals a zero-membership user by lazily
 * provisioning a personal workspace (design §2 — covers accounts created
 * between deploy and the backfill migration, since registration is open).
 *
 * @throws {WorkspaceForbiddenError} when `opts.requireRole === "owner"` and
 * the caller's role in the active workspace isn't `"owner"`.
 */
export async function getWorkspaceContext(
  opts?: { requireRole?: "owner" },
): Promise<WorkspaceContext | null> {
  const user = await getCurrentUser();
  if (!user) {
    return null;
  }

  let memberships = await prisma.workspaceMember.findMany({
    where: { userId: user.id },
    include: { workspace: true },
  });

  if (memberships.length === 0) {
    // Self-heal via the shared advisory-locked core (review fix round 1) —
    // safe against a concurrent first-touch request provisioning in parallel:
    // the loser adopts the winner's workspace instead of creating a second.
    await ensurePersonalWorkspace(user.id);
    memberships = await prisma.workspaceMember.findMany({
      where: { userId: user.id },
      include: { workspace: true },
    });
  }

  const cookieStore = await cookies();
  const cookieValue = cookieStore.get(ACTIVE_WORKSPACE_COOKIE)?.value;
  const activeWorkspaceId = resolveActiveMembershipId(memberships, cookieValue);
  const active = memberships.find((membership) => membership.workspaceId === activeWorkspaceId);

  if (!active) {
    return null;
  }

  if (opts?.requireRole === "owner" && active.role !== "owner") {
    throw new WorkspaceForbiddenError();
  }

  // The cookie named a workspace, and resolveActiveMembershipId did not pick
  // it, so it is not among this person's memberships (no new query).
  const noLongerMemberOf = cookieValue && cookieValue !== active.workspaceId ? cookieValue : undefined;

  // 21a: the plan columns, from the row already read, only with billing on.
  // R93-F: with operatorOwned when an operator is among the owners of a
  // workspace that would otherwise be ended (the owners are read only then),
  // so every route's block follows exemptFromBilling, as Settings does.
  const billing = billingEnabled()
    ? await withOperatorOwnership(active.workspace.id, {
        billingExempt: active.workspace.billingExempt,
        plan: active.workspace.plan,
        planStatus: active.workspace.planStatus,
        trialEndsAt: active.workspace.trialEndsAt,
        currentPeriodEnd: active.workspace.currentPeriodEnd,
        // R10-security M1: paysForPlan needs it (Settings, Plan's per-person note).
        planPaidAt: active.workspace.planPaidAt,
      })
    : {};

  return {
    user,
    workspace: {
      id: active.workspace.id,
      name: active.workspace.name,
      companyWebsite: active.workspace.companyWebsite,
      defaultHashtags: active.workspace.defaultHashtags,
      // Approval workflow: POST /api/posts reads this to decide whether a
      // member's post is held for owner approval (lib/approval.ts).
      requireApproval: active.workspace.requireApproval,
      // 2026-11-10: the default Google button, shown in Settings and Create.
      googleButtonType: active.workspace.googleButtonType,
      googleButtonUrl: active.workspace.googleButtonUrl,
      // 2026-11-30: what Create and Add many start a YouTube post on.
      youtubePrivacyDefault: active.workspace.youtubePrivacyDefault,
      // About your business: facts for the AI routes (lib/businessFacts.ts).
      businessFacts: active.workspace.businessFacts,
      // Brand voice: the AI routes append it to their prompts, so it must come
      // from the caller's own workspace (lib/brandVoice.ts).
      brandVoice: active.workspace.brandVoice,
      brandVoiceExamples: active.workspace.brandVoiceExamples,
      // Tracking tags: the Create and Queue footers carry it with the website,
      // so their previews and counters show the tagged link.
      trackWebsiteLinks: active.workspace.trackWebsiteLinks,
      // R96-L: the text before the website in the footer, for Settings and the previews.
      websiteLine: active.workspace.websiteLine,
      // Pause (2026-11-10): the routes pass these to workspaceBlock
      // (lib/workspaceStatus.ts) and the banner shows its message. Read on every
      // request, so a pause or resume takes effect on the next one.
      pausedAt: active.workspace.pausedAt,
      pausedReason: active.workspace.pausedReason,
      ...billing,
    },
    role: active.role,
    ...(noLongerMemberOf ? { noLongerMemberOf } : {}),
  };
}

/**
 * Shared route-layer owner gate (review fix round 1, Minor 1 — hoisted from
 * 4 byte-identical per-route copies). Resolves the caller's owner-role
 * workspace context, or an error response for the route to return as-is:
 * 401 {@link signedOutResponse} when unauthenticated, 403 `{ error: "Only
 * the workspace owner can do that." }` when {@link getWorkspaceContext}
 * throws {@link WorkspaceForbiddenError}. Anything else rethrows (routes
 * surface it through their own 500 handling). Usage:
 *
 *   const contextOrError = await requireOwnerContext();
 *   if (contextOrError instanceof NextResponse) return contextOrError;
 */
export async function requireOwnerContext(): Promise<WorkspaceContext | NextResponse> {
  try {
    const context = await getWorkspaceContext({ requireRole: "owner" });
    if (!context) {
      return signedOutResponse();
    }
    return context;
  } catch (error) {
    if (error instanceof WorkspaceForbiddenError) {
      return NextResponse.json({ error: error.message }, { status: 403 });
    }
    throw error;
  }
}

/**
 * Owner gate for the 7 OAuth `/api/auth/<platform>/start` routes (Task 6,
 * design §5). These are browser redirect handlers, not JSON APIs, so the
 * failure modes differ from {@link requireOwnerContext}:
 *
 *   - Unauthenticated: returns `null` so the CALLER keeps its own
 *     pre-existing `/login` redirect — every start route already had its own
 *     (slightly different) unauthenticated behavior before workspaces, and
 *     this preserves it unchanged rather than centralizing a new one.
 *   - The request's `?workspaceId=` is absent or not the active workspace:
 *     redirects to `/settings?error=<platform>_workspace_changed` (F3),
 *     checked first, whatever the role (R67).
 *   - Authenticated but not owner: new territory these routes never had to
 *     handle pre-workspaces, so it uniformly redirects to
 *     `/settings?error=<errorCode>` (the OAuth-callback error-redirect
 *     convention every route already follows for its OTHER failure
 *     branches).
 *   - Owner: returns the {@link WorkspaceContext} so the route can embed
 *     `workspace.id` in the OAuth state.
 *
 * Usage:
 *   const contextOrRedirect = await requireOwnerContextForOAuthStart(request, "facebook_page_not_workspace_owner");
 *   if (contextOrRedirect instanceof NextResponse) return contextOrRedirect;
 *   if (!contextOrRedirect) return <route's existing unauthenticated redirect>;
 */
export async function requireOwnerContextForOAuthStart(
  request: Request,
  errorCode: string,
): Promise<WorkspaceContext | NextResponse | null> {
  const context = await getWorkspaceContext();
  if (!context) return null;
  // F3 (2026-11-14 review, R1 security H1): the active workspace is one
  // cookie for every tab, so a Connect clicked in a tab rendered for
  // another workspace would sign a state for the active one and attach the
  // account there. The link carries the page's `?workspaceId=`; an absent
  // or different one is refused here, before any state is signed. The
  // callbacks keep trusting only the signed state.
  // R67 new-customer L2: compared BEFORE the role, as R28 did for the JSON
  // routes. An owner of A whose other tab switched to B, where they are a
  // member, was told only the owner can connect.
  const sent = new URL(request.url).searchParams.get("workspaceId");
  if (sent !== context.workspace.id) {
    const url = new URL("/settings", request.url);
    // "<platform>_not_workspace_owner" -> "<platform>_workspace_changed", or
    // (R88-N) "_workspace_left" when the tab was for a workspace the person
    // is no longer a member of: they cannot switch back to it.
    const suffix = sent !== null && sent === context.noLongerMemberOf ? "_workspace_left" : "_workspace_changed";
    url.searchParams.set("error", errorCode.replace(/_not_workspace_owner$/, suffix));
    return NextResponse.redirect(url);
  }
  if (context.role !== "owner") {
    const url = new URL("/settings", request.url);
    url.searchParams.set("error", errorCode);
    return NextResponse.redirect(url);
  }
  return context;
}

/**
 * OAuth callback re-check (Task 6, design §5): after `verifyOAuthState`
 * resolves `{ userId, workspaceId }`, every callback re-verifies the caller
 * is STILL an owner of that workspace before writing a connection —
 * ownership could have changed (e.g. the owner removed themselves, or was
 * demoted by another owner in a future multi-owner world) between the
 * redirect to the provider and the return trip. Unlike
 * {@link getWorkspaceContext}, this checks a SPECIFIC (userId, workspaceId)
 * pair carried by the verified state, not the caller's current
 * active-workspace cookie.
 */
export async function isWorkspaceOwner(userId: string, workspaceId: string): Promise<boolean> {
  const membership = await prisma.workspaceMember.findFirst({
    where: { workspaceId, userId, role: "owner" },
  });
  return membership !== null;
}
