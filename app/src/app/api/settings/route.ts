import { NextResponse } from "next/server";
import { getWorkspaceContext } from "@/lib/workspace";
import { prisma } from "@/lib/db";
import { invalidJsonBodyResponse, readJsonObject } from "@/lib/http";
import { logger } from "@/lib/logger";
import { renderedWorkspaceRefusal, ROLE_CHANGED_MESSAGE } from "@/lib/workspaceChanged";
import { parseGoogleButton } from "@/lib/googlePostOptions";
import { cleanBrandVoice, cleanBrandVoiceExamples } from "@/lib/brandVoice";
import { cleanBusinessFacts } from "@/lib/businessFacts";
import { normalizePostingSlots, readPostingSlots, type PostingSlot } from "@/lib/postingSlots";
import { Prisma } from "@prisma/client";
import { signedOutResponse } from "@/lib/signedOutResponse";
import { isYouTubePrivacy, type YouTubePrivacy } from "@/lib/youtubePrivacy";
import { WEBSITE_LINE_MAX_LENGTH, type CaptionFooterUser } from "@/lib/captionFooter";
import {
  footerChangesPublishedText,
  heldPostCount,
  holdMembersScheduledPosts,
  notifyOwnersOfHeldPosts,
  withdrawClientApprovalsShowingFooter,
  type HeldPost,
} from "@/lib/approval";
import { countWord } from "@/lib/plural";
import { notifyOwnersOfApprovalRequest } from "@/server/notifications/approvalRequested";
import { resolvePlatformCaptions } from "@/server/jobs/posting";

export const COMPANY_WEBSITE_MAX_LENGTH = 2048;
export const DEFAULT_HASHTAGS_MAX_LENGTH = 1024;
// Roadmap Phase 6: matches the Prisma schema's `@default(true)` so an omitted
// field behaves the same at the API layer as a never-touched DB row.
export const NOTIFY_ON_POST_COMPLETE_DEFAULT = true;
// Team Workspaces (Task 6, design §4). The same sentence as
// WorkspaceForbiddenError's default (src/lib/workspace.ts). This route's gate
// is CONDITIONAL (only the footer fields are owner-only — notifyOnPostComplete
// is open to any member), so it can't just delegate the whole route to
// requireOwnerContext()/WorkspaceForbiddenError the way the fully owner-gated
// routes do. R66 pages-a-2 L1: members never see the owner fields, so a member
// who sends one had a page drawn for an owner; the sentence says to reload.
export const OWNER_ONLY_FOOTER_ERROR = ROLE_CHANGED_MESSAGE;

/**
 * Team Workspaces (Task 6, design §4): the caption footer moved to the
 * Workspace row (brand-level, owner-only); `notifyOnPostComplete` stays a
 * per-user preference. A key ABSENT from the request body is omitted from
 * `data` entirely — distinct from an explicit `null`, which normalizes to
 * "present, clear this field". This lets a partial request (e.g. a member
 * toggling only their notification preference) leave the fields it doesn't
 * mention untouched, instead of the old full-replace semantics.
 */
export interface ParsedSettingsInput {
  companyWebsite?: string | null;
  defaultHashtags?: string | null;
  /**
   * R96-L: the text before the website in the footer. Workspace-level and
   * OWNER-ONLY, like the website. Trimmed; "" = the website alone; null = the
   * default wording (lib/captionFooter.ts).
   */
  websiteLine?: string | null;
  notifyOnPostComplete?: boolean;
  /** The daily problems email (2026-11-10). Per-user, like notifyOnPostComplete. */
  notifyDailyDigest?: boolean;
  /** The new Google review email (2026-11-10). Per-user, like notifyOnPostComplete. */
  notifyNewReviews?: boolean;
  /** The monthly report email (18b). Per-user, like notifyOnPostComplete. */
  notifyMonthlyReport?: boolean;
  /** The Monday email (2026-12-28). Per-user, like notifyOnPostComplete. */
  notifyMondayEmail?: boolean;
  /**
   * Approval workflow (2026-07-26). Workspace-level and OWNER-ONLY, same class
   * as the footer fields — it governs whether members' posts publish directly.
   */
  requireApproval?: boolean;
  /**
   * 2026-11-10 — the button every Google post gets unless the post chose its
   * own. Workspace-level and OWNER-ONLY, like the footer. Both null = none; the
   * url is null for CALL.
   */
  googleButtonType?: string | null;
  googleButtonUrl?: string | null;
  /**
   * About your business (2026-12-27): facts for the AI prompts. Workspace-level
   * and OWNER-ONLY. Cleaned by lib/businessFacts.ts; null clears.
   */
  businessFacts?: string | null;
  /**
   * Brand voice (brief 15): how the business sounds, appended to the AI prompts.
   * Workspace-level and OWNER-ONLY. Cleaned by lib/brandVoice.ts; null clears.
   */
  brandVoice?: string | null;
  brandVoiceExamples?: string | null;
  /**
   * Tracking tags (brief 20): the website link names the platform it was posted
   * on. Workspace-level and OWNER-ONLY; null normalizes to off.
   */
  trackWebsiteLinks?: boolean;
  /**
   * Posting times (brief 11): the workspace's usual weekly times, sorted and
   * de-duplicated by lib/postingSlots.ts. Workspace-level and OWNER-ONLY; null
   * or an empty list clears them.
   */
  postingSlots?: PostingSlot[];
  /**
   * 2026-11-30: the visibility new YouTube posts start with. Workspace-level
   * and OWNER-ONLY; null clears it, which reads as Public.
   */
  youtubePrivacyDefault?: YouTubePrivacy | null;
}

export type SettingsValidationResult =
  | { ok: true; data: ParsedSettingsInput }
  | { ok: false; error: string };

function hasKey(record: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

/**
 * Validate a present optional string field from an unknown parsed JSON body.
 * Only called when the field's key is present in the body (see `hasKey`
 * gating in `parseSettingsInput`) — absence is handled by the caller, not
 * this function.
 *
 * - An explicit `null` is valid and normalizes to `null` ("clear this field").
 * - Any non-string, non-null value (number, boolean, object, array) is
 *   rejected.
 * - The value is trimmed; a value that is empty or whitespace-only after
 *   trimming normalizes to `null` (matches the pre-existing `field || null`
 *   persistence behavior for falsy input).
 * - A trimmed value longer than `maxLength` is rejected.
 */
function validateOptionalString(
  value: unknown,
  label: string,
  maxLength: number,
): { ok: true; value: string | null } | { ok: false; error: string } {
  if (value === null) {
    return { ok: true, value: null };
  }

  if (typeof value !== "string") {
    return { ok: false, error: unreadableFieldText(label) };
  }

  const trimmed = value.trim();

  if (trimmed.length > maxLength) {
    return {
      ok: false,
      error: `${label} can be up to ${maxLength.toLocaleString("en-US")} characters.`,
    };
  }

  return { ok: true, value: trimmed.length > 0 ? trimmed : null };
}

/**
 * R42 pages-a L5: a refusal names the field as Settings shows it, never its
 * code name. Only a page other than Settings' form (or an old copy of it) can
 * send a wrong type, so reloading is the step that works.
 */
function unreadableFieldText(label: string): string {
  return `Couldn't read ${label}. Reload the page and save again.`;
}

/** A checkbox's refusal: its label as Settings shows it, quoted. */
const checkboxText = (label: string) => unreadableFieldText(`"${label}"`);

/**
 * Validate a present `notifyOnPostComplete` value. Only called when the key
 * is present in the body — absence is handled by the caller.
 *
 * - An explicit `null` is valid and normalizes to the schema default
 *   (`true`) — there's no meaningful "null" notification preference.
 * - Any non-boolean value (string, number, object, array) is rejected.
 */
function validateBoolean(
  value: unknown,
  label: string,
): { ok: true; value: boolean } | { ok: false; error: string } {
  if (value === null) {
    return { ok: true, value: NOTIFY_ON_POST_COMPLETE_DEFAULT };
  }

  if (typeof value !== "boolean") {
    return { ok: false, error: checkboxText(label) };
  }

  return { ok: true, value };
}

/**
 * Validate + normalize an `unknown` parsed JSON body into the known settings
 * fields (`companyWebsite`, `defaultHashtags`, `notifyOnPostComplete`). Any
 * other top-level fields present on the body are ignored, not rejected. Only
 * keys ACTUALLY PRESENT in the body appear on the returned `data` — see
 * {@link ParsedSettingsInput}.
 *
 * Exported (and kept a pure function of its input) so it can be unit tested
 * directly without exercising the HTTP handler.
 */
export function parseSettingsInput(body: unknown): SettingsValidationResult {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return { ok: false, error: "Couldn't read your settings. Reload the page and save again." };
  }

  const record = body as Record<string, unknown>;
  const data: ParsedSettingsInput = {};

  if (hasKey(record, "companyWebsite")) {
    const result = validateOptionalString(
      record.companyWebsite,
      "Company website",
      COMPANY_WEBSITE_MAX_LENGTH,
    );
    if (!result.ok) {
      return { ok: false, error: result.error };
    }
    data.companyWebsite = result.value;
  }

  if (hasKey(record, "defaultHashtags")) {
    const result = validateOptionalString(
      record.defaultHashtags,
      "Default hashtags",
      DEFAULT_HASHTAGS_MAX_LENGTH,
    );
    if (!result.ok) {
      return { ok: false, error: result.error };
    }
    data.defaultHashtags = result.value;
  }

  if (hasKey(record, "websiteLine")) {
    // R96-L: unlike the website, an emptied box is kept as "" (the website alone
    // on its line); only null means the default wording.
    const result = validateOptionalString(record.websiteLine, "Website line", WEBSITE_LINE_MAX_LENGTH);
    if (!result.ok) {
      return { ok: false, error: result.error };
    }
    data.websiteLine = result.value ?? (record.websiteLine === null ? null : "");
  }

  if (hasKey(record, "notifyOnPostComplete")) {
    const result = validateBoolean(record.notifyOnPostComplete, "Email me when a post finishes");
    if (!result.ok) {
      return { ok: false, error: result.error };
    }
    data.notifyOnPostComplete = result.value;
  }

  if (hasKey(record, "notifyDailyDigest")) {
    // Null normalizes to on, the schema default, like notifyOnPostComplete.
    const result = validateBoolean(record.notifyDailyDigest, "Email me a daily summary");
    if (!result.ok) {
      return { ok: false, error: result.error };
    }
    data.notifyDailyDigest = result.value;
  }

  if (hasKey(record, "notifyNewReviews")) {
    // Null normalizes to on, the schema default, like notifyOnPostComplete.
    const result = validateBoolean(record.notifyNewReviews, "Email me when a new Google review arrives");
    if (!result.ok) {
      return { ok: false, error: result.error };
    }
    data.notifyNewReviews = result.value;
  }

  if (hasKey(record, "notifyMonthlyReport")) {
    // Null normalizes to on, the schema default, like notifyOnPostComplete.
    const result = validateBoolean(record.notifyMonthlyReport, "Email me the monthly report");
    if (!result.ok) {
      return { ok: false, error: result.error };
    }
    data.notifyMonthlyReport = result.value;
  }

  if (hasKey(record, "notifyMondayEmail")) {
    // Null normalizes to on, the schema default, like notifyOnPostComplete.
    const result = validateBoolean(record.notifyMondayEmail, "Email me on Mondays what last week brought");
    if (!result.ok) {
      return { ok: false, error: result.error };
    }
    data.notifyMondayEmail = result.value;
  }

  if (hasKey(record, "requireApproval")) {
    // An explicit `null` normalizes to off — matching the schema default, same
    // convention validateBoolean uses for notifyOnPostComplete.
    if (record.requireApproval !== null && typeof record.requireApproval !== "boolean") {
      return { ok: false, error: checkboxText("Require my approval for members' posts") };
    }
    data.requireApproval = record.requireApproval === true;
  }

  // R77-G: a link alone cannot be checked, and reading its absent type as "no
  // button" would clear a button nobody touched.
  if (hasKey(record, "googleButtonUrl") && !hasKey(record, "googleButtonType")) {
    return { ok: false, error: unreadableFieldText(`"Button link"`) };
  }

  // The two keys are one setting: the type present sets both. An empty or
  // null type is "no button" and clears the link too.
  if (hasKey(record, "googleButtonType")) {
    const type = record.googleButtonType;
    if (type === undefined || type === null || type === "") {
      data.googleButtonType = null;
      data.googleButtonUrl = null;
    } else {
      const result = parseGoogleButton({ type, url: record.googleButtonUrl });
      if (!result.ok) {
        return { ok: false, error: result.error };
      }
      data.googleButtonType = result.value?.type ?? null;
      data.googleButtonUrl = result.value?.url ?? null;
    }
  }

  if (hasKey(record, "businessFacts")) {
    const result = cleanBusinessFacts(record.businessFacts);
    if (!result.ok) {
      return { ok: false, error: result.error };
    }
    data.businessFacts = result.value;
  }

  if (hasKey(record, "brandVoice")) {
    const result = cleanBrandVoice(record.brandVoice);
    if (!result.ok) {
      return { ok: false, error: result.error };
    }
    data.brandVoice = result.value;
  }

  if (hasKey(record, "brandVoiceExamples")) {
    const result = cleanBrandVoiceExamples(record.brandVoiceExamples);
    if (!result.ok) {
      return { ok: false, error: result.error };
    }
    data.brandVoiceExamples = result.value;
  }

  if (hasKey(record, "trackWebsiteLinks")) {
    // Null normalizes to off, the schema default, like requireApproval.
    if (record.trackWebsiteLinks !== null && typeof record.trackWebsiteLinks !== "boolean") {
      return { ok: false, error: checkboxText("Add tracking tags to my website link") };
    }
    data.trackWebsiteLinks = record.trackWebsiteLinks === true;
  }

  if (hasKey(record, "postingSlots")) {
    const result = normalizePostingSlots(record.postingSlots);
    if (!result.ok) {
      return { ok: false, error: result.error };
    }
    data.postingSlots = result.slots;
  }

  if (hasKey(record, "youtubePrivacyDefault")) {
    const value = record.youtubePrivacyDefault;
    if (value !== null && !isYouTubePrivacy(value)) {
      return { ok: false, error: unreadableFieldText(`"YouTube visibility for new posts"`) };
    }
    data.youtubePrivacyDefault = value;
  }

  return { ok: true, data };
}

/**
 * True when the parsed body attempts to touch any caption-footer field —
 * PRESENCE-based (a key in the request, even set to `null` to clear it), not
 * value-based. Gates the owner-only branch in `POST` below.
 */
export function touchesWorkspaceFooter(data: ParsedSettingsInput): boolean {
  return "companyWebsite" in data || "defaultHashtags" in data || "websiteLine" in data;
}

/**
 * True when the body touches ANY workspace-level, owner-only field: the caption
 * footer (above), the approval flag, the default Google button, the business
 * facts, the brand voice, the tracking tags, the posting times or the YouTube
 * visibility for new posts. This is the gate for both the 403 and the
 * `workspace.update` branch in `POST`.
 */
export function touchesOwnerOnlyWorkspaceFields(data: ParsedSettingsInput): boolean {
  return (
    touchesWorkspaceFooter(data) ||
    "requireApproval" in data ||
    "googleButtonType" in data ||
    "businessFacts" in data ||
    "brandVoice" in data ||
    "brandVoiceExamples" in data ||
    "trackWebsiteLinks" in data ||
    "postingSlots" in data ||
    "youtubePrivacyDefault" in data
  );
}

/** R78-E: the posting times changed after the page loaded them. */
export const POSTING_SLOTS_CHANGED_ERROR =
  "Posting times were changed somewhere else. Reload this page to see them, then make your change again.";

/** About your business holds another text than the one the page loaded. */
export const BUSINESS_FACTS_CHANGED_ERROR =
  "Nothing was saved: About your business has changed since this page loaded it. Copy your text, reload this page to see the new one, then make your change again.";

/**
 * R111-A: what the save did beyond the settings themselves, in the toast:
 * the posts approval now holds, and the client approvals a footer change took
 * back. Empty when it did neither.
 */
export function settingsSaveNotice(counts: { postsHeld: number; clientApprovalsWithdrawn: number }): string {
  const parts: string[] = [];
  const held = counts.postsHeld;
  if (held > 0) {
    parts.push(
      `${held} ${countWord(held, "post a member", "posts members")} had already scheduled now ${countWord(held, "waits", "wait")} for an owner's approval in the Queue.`,
    );
  }
  const withdrawn = counts.clientApprovalsWithdrawn;
  if (withdrawn > 0) {
    parts.push(
      // R118: a client approval is no gate: the posts still go out at their time.
      `The footer changed, so your client's approval was withdrawn on ${withdrawn} scheduled ${countWord(withdrawn, "post", "posts")}. The review link shows ${countWord(withdrawn, "it", "them")} with the new footer for them to approve again; ${countWord(withdrawn, "it still goes", "they still go")} out at ${countWord(withdrawn, "its", "their")} time.`,
    );
  }
  return parts.join(" ");
}

/** The footer every caption publishes with, as stored or as this save leaves it (tracking tags included). */
function footerOf(source: CaptionFooterUser): CaptionFooterUser {
  return {
    companyWebsite: source.companyWebsite,
    defaultHashtags: source.defaultHashtags,
    websiteLine: source.websiteLine,
    trackWebsiteLinks: source.trackWebsiteLinks,
  };
}

export async function POST(request: Request) {
  // Before the caller is checked: a request held open must not act on an old answer (lib/bodyBeforeCaller.guard.test.ts).
  const body = await readJsonObject(request);
  const context = await getWorkspaceContext();

  if (!context) {
    return signedOutResponse();
  }
  if (!body) {
    return invalidJsonBodyResponse();
  }

  // F3 (2026-11-14 review, R1 security H1): the active workspace is one
  // cookie for every tab, so the forms send the workspace their page was
  // rendered for; a form left open on another workspace saves nothing, not
  // even the caller's own email choices sent with it.
  const refusal = renderedWorkspaceRefusal(body.workspaceId, context);
  if (refusal) {
    return refusal;
  }

  const validation = parseSettingsInput(body);
  if (!validation.ok) {
    return NextResponse.json({ error: validation.error }, { status: 400 });
  }

  const { data } = validation;
  const updatesWorkspace = touchesOwnerOnlyWorkspaceFields(data);

  // R78-E: the posting times the form loaded. The column is replaced whole, so
  // a tab left open would drop times another owner added since; with this the
  // save lands only over that same list. Left out (an older open page): as before.
  let basePostingSlots: PostingSlot[] | null = null;
  if (data.postingSlots && hasKey(body, "basePostingSlots")) {
    const base = normalizePostingSlots(body.basePostingSlots);
    if (!base.ok) {
      return NextResponse.json(
        { error: "Couldn't read the posting times this page loaded. Reload this page, then save again." },
        { status: 400 },
      );
    }
    basePostingSlots = base.slots;
  }
  // The same for About your business, which is replaced whole too.
  const baseBusinessFacts =
    "businessFacts" in data && typeof body.baseBusinessFacts === "string" ? body.baseBusinessFacts : null;

  // Team Workspaces (Task 6, design §4): the caption footer is workspace
  // (brand) level and owner-only to change. A member request that touches
  // it is rejected WHOLESALE — no partial application of a notifyOnPostComplete
  // sent in the same body — simplest fail-closed behavior. Task 7 splits the
  // settings form so members never see footer inputs at all; until then, a
  // member submitting the (still-combined) form gets this 403.
  if (updatesWorkspace && context.role !== "owner") {
    return NextResponse.json({ error: OWNER_ONLY_FOOTER_ERROR }, { status: 403 });
  }

  // R42 pages-a L5: the two writes are separate, so a failure says which part was kept.
  let workspaceSaved = false;
  let heldPosts: HeldPost[] = [];
  let clientApprovalsWithdrawn = 0;
  try {
    if (updatesWorkspace) {
      const workspaceData: {
        companyWebsite?: string | null;
        defaultHashtags?: string | null;
        websiteLine?: string | null;
        requireApproval?: boolean;
        googleButtonType?: string | null;
        googleButtonUrl?: string | null;
        businessFacts?: string | null;
        brandVoice?: string | null;
        brandVoiceExamples?: string | null;
        trackWebsiteLinks?: boolean;
        postingSlots?: Prisma.InputJsonValue | typeof Prisma.DbNull;
        youtubePrivacyDefault?: string | null;
      } = {};
      if ("companyWebsite" in data) {
        workspaceData.companyWebsite = data.companyWebsite;
      }
      if ("defaultHashtags" in data) {
        workspaceData.defaultHashtags = data.defaultHashtags;
      }
      if ("websiteLine" in data) {
        workspaceData.websiteLine = data.websiteLine;
      }
      if ("requireApproval" in data) {
        workspaceData.requireApproval = data.requireApproval;
      }
      if ("googleButtonType" in data) {
        workspaceData.googleButtonType = data.googleButtonType;
        workspaceData.googleButtonUrl = data.googleButtonUrl;
      }
      if ("businessFacts" in data) {
        workspaceData.businessFacts = data.businessFacts;
      }
      if ("brandVoice" in data) {
        workspaceData.brandVoice = data.brandVoice;
      }
      if ("brandVoiceExamples" in data) {
        workspaceData.brandVoiceExamples = data.brandVoiceExamples;
      }
      if ("trackWebsiteLinks" in data) {
        workspaceData.trackWebsiteLinks = data.trackWebsiteLinks;
      }
      if ("youtubePrivacyDefault" in data) {
        workspaceData.youtubePrivacyDefault = data.youtubePrivacyDefault;
      }
      if (data.postingSlots) {
        // No times is a null column, the same as a workspace that never saved any.
        workspaceData.postingSlots =
          data.postingSlots.length > 0
            ? (data.postingSlots as unknown as Prisma.InputJsonValue)
            : Prisma.DbNull;
      }

      // R111-A: approval turned on holds the posts members already scheduled,
      // and a footer that publishes differently takes back the client's
      // approval of the scheduled posts whose review card shows the footer
      // (the same withdrawal as the Queue's edit).
      // Both in the settings' own transaction: the setting is never saved
      // without them.
      const workspaceId = context.workspace.id;
      const switchesApprovalOn = data.requireApproval === true && !context.workspace.requireApproval;
      const changesFooter =
        (touchesWorkspaceFooter(data) || "trackWebsiteLinks" in data) &&
        footerChangesPublishedText(footerOf(context.workspace), footerOf({ ...context.workspace, ...workspaceData }));
      const now = new Date();

      const written = await prisma.$transaction(async (tx) => {
        if (basePostingSlots || baseBusinessFacts !== null) {
          // Compared as the page reads them, then written only while the columns
          // still hold exactly the values read: compare-and-set.
          const row = await tx.workspace.findUnique({
            where: { id: workspaceId },
            select: { postingSlots: true, businessFacts: true },
          });
          const unchanged: Prisma.WorkspaceWhereInput = {};
          if (basePostingSlots) {
            const stored = row?.postingSlots ?? null;
            if (JSON.stringify(readPostingSlots(stored)) !== JSON.stringify(basePostingSlots)) {
              return { conflict: POSTING_SLOTS_CHANGED_ERROR };
            }
            unchanged.postingSlots = { equals: stored === null ? Prisma.DbNull : (stored as Prisma.InputJsonValue) };
          }
          if (baseBusinessFacts !== null) {
            const stored = row?.businessFacts ?? null;
            // The same text again (a save whose answer was lost) replaces nothing.
            if ((stored ?? "") !== baseBusinessFacts && stored !== data.businessFacts) {
              return { conflict: BUSINESS_FACTS_CHANGED_ERROR };
            }
            unchanged.businessFacts = stored;
          }
          const { count } = await tx.workspace.updateMany({
            where: { id: workspaceId, ...unchanged },
            data: workspaceData,
          });
          if (count !== 1) {
            return { conflict: basePostingSlots ? POSTING_SLOTS_CHANGED_ERROR : BUSINESS_FACTS_CHANGED_ERROR };
          }
        } else {
          await tx.workspace.update({
            where: { id: workspaceId },
            data: workspaceData,
          });
        }
        const held = switchesApprovalOn ? await holdMembersScheduledPosts(tx, { workspaceId, now }) : [];
        const withdrawn = changesFooter ? await withdrawClientApprovalsShowingFooter(tx, workspaceId) : 0;
        return { held, withdrawn };
      });
      if ("conflict" in written) return NextResponse.json({ error: written.conflict }, { status: 409 });
      workspaceSaved = true;
      heldPosts = written.held;
      clientApprovalsWithdrawn = written.withdrawn;
    }

    // After the commit, as for a new submission. Never throws.
    if (heldPosts.length > 0) {
      await notifyOwnersOfHeldPosts(
        { notify: notifyOwnersOfApprovalRequest, resolvePlatformCaptions },
        { workspaceId: context.workspace.id, workspaceName: context.workspace.name, held: heldPosts },
      );
    }

    // The email preferences are the caller's own, open to any member.
    const userData: {
      notifyOnPostComplete?: boolean;
      notifyDailyDigest?: boolean;
      notifyNewReviews?: boolean;
      notifyMonthlyReport?: boolean;
      notifyMondayEmail?: boolean;
    } = {};
    if ("notifyOnPostComplete" in data) {
      userData.notifyOnPostComplete = data.notifyOnPostComplete;
    }
    if ("notifyDailyDigest" in data) {
      userData.notifyDailyDigest = data.notifyDailyDigest;
    }
    if ("notifyNewReviews" in data) {
      userData.notifyNewReviews = data.notifyNewReviews;
    }
    if ("notifyMonthlyReport" in data) {
      userData.notifyMonthlyReport = data.notifyMonthlyReport;
    }
    if ("notifyMondayEmail" in data) {
      userData.notifyMondayEmail = data.notifyMondayEmail;
    }
    if (Object.keys(userData).length > 0) {
      await prisma.user.update({
        where: { id: context.user.id },
        data: userData,
      });
    }

    // The business facts and the brand voice are cleaned (blank lines, over-long
    // text, hashtags), so the form puts back what was stored and the owner sees
    // it without reloading.
    const stored: {
      businessFacts?: string | null;
      brandVoice?: string | null;
      brandVoiceExamples?: string | null;
      postingSlots?: PostingSlot[];
    } = {};
    if ("businessFacts" in data) {
      stored.businessFacts = data.businessFacts;
    }
    if ("brandVoice" in data) {
      stored.brandVoice = data.brandVoice;
    }
    if ("brandVoiceExamples" in data) {
      stored.brandVoiceExamples = data.brandVoiceExamples;
    }
    if (data.postingSlots) {
      stored.postingSlots = data.postingSlots;
    }

    const postsHeld = heldPostCount(heldPosts);
    const notice = settingsSaveNotice({ postsHeld, clientApprovalsWithdrawn });
    return NextResponse.json(
      {
        success: true,
        ...stored,
        ...(postsHeld > 0 ? { postsHeld } : {}),
        ...(clientApprovalsWithdrawn > 0 ? { clientApprovalsWithdrawn } : {}),
        ...(notice ? { notice } : {}),
      },
      { status: 200 },
    );
  } catch (error) {
    logger.error("[POST /api/settings] Error", { error, userId: context.user.id });
    const sentence = workspaceSaved
      ? "Your workspace settings were saved, but your email choices weren't. Save again in a moment."
      : "Couldn't save your settings. Nothing changed. Try again in a moment.";
    return NextResponse.json({ error: sentence }, { status: 500 });
  }
}
