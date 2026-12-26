"use client";

import { useCallback, useEffect, useRef, useState, type MouseEvent } from "react";
import { useRouter } from "next/navigation";
import { useSession } from "next-auth/react";
import { Copy } from "lucide-react";
import type { WorkspaceRole } from "@prisma/client";

import { AnnouncedText } from "@/components/ui/announcer";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Alert } from "@/components/ui/alert";
import { Card } from "@/components/ui/card";
import {
  ConfirmDialog,
  ConfirmFailureShown,
  confirmFailureText,
  Dialog,
  DialogBody,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { LoadError, loadErrorAsksReload, ROLE_CHANGED_MESSAGE } from "@/components/load-error";
import { CharacterCount, refuseOverLimit } from "@/components/ui/character-count";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { useToast } from "@/components/ui/toast";
import { answerLostText } from "@/lib/answerLost";
import { afterWorkspaceChange } from "@/lib/afterWorkspaceChange";
import { useLeaveWarning } from "@/hooks/useLeaveWarning";
import { SETTINGS_INVITE_LEAVE_MESSAGE, SETTINGS_LEAVE_MESSAGE, dropLeaveGuards } from "@/lib/leaveWarning";
import { removeBulkDrafts } from "@/lib/bulkDraft";
import { browserDraftStorage, removeCreateDrafts } from "@/lib/createDraft";
import { CLIENT_LINKS_NOT_MADE_MESSAGE, copiesWorkAgainWhen, type ClientLinkBlockKind } from "@/lib/clientLinkWording";
import { formatDisplayDate, undoLockedAnswer, type UndoLockKind } from "@/lib/displayDate";
import { workspaceNameMatches } from "@/lib/workspaceNameMatch";
import { focusAfterPress } from "@/lib/focusAfter";
import { memberRemovalOutcome, type MemberRemovalOutcome } from "@/lib/memberRemoval";
import { fetchOrNoAnswer, isNoConnection } from "@/lib/requestNoAnswer";
import { SIGNED_OUT_ERROR } from "@/lib/signedOutMessage";
import { readWorkspaceRefusalText, withWorkspaceId } from "@/lib/workspaceChanged";
import { soleOwnerLeaveCase, soleOwnerLeaveStep } from "@/lib/leaveRefusals";
import { PAID_PLAN_WORKSPACE_DELETE_SENTENCE } from "@/lib/planCopy";
import { personLabel } from "@/lib/usageLimits";
import { announceWorkspaceChange } from "@/lib/workspaceChangeEvent";

import { FormError, useClearedOnClose } from "./account-section";
import { announceClientLinksReplaced, subscribeClientLinksReplaced } from "./client-links-refresh";

/** GET /api/workspaces/members list item — owner-only route (SEC-1: never fetched for a member). */
interface Member {
  userId: string;
  email: string;
  name: string | null;
  role: WorkspaceRole;
  joinedAt: string;
}

/**
 * A Team card row (owners' view): the one label rule (personLabel, owner
 * reader), so a blank or spaces-only name shows the address, and the address
 * goes under a real name only.
 */
export function teamMemberLines(member: Pick<Member, "name" | "email">): { label: string; email: string | null } {
  return { label: personLabel(member, true), email: member.name?.trim() ? member.email : null };
}

/**
 * R27 MM3 (new-customer L1): the invite route turns the old link off before it
 * answers, so when the answer is lost a new link may exist and the old one be
 * dead. Never "nothing changed".
 */
export const INVITE_MAYBE_MADE_MESSAGE = answerLostText(
  "a new invite link may have been made, which turns the old one off",
  "Reload this page and check Invite link before you send a link.",
);

/**
 * What a made invite link says. R58 new-customer-2 L1: making one turns the
 * old one off (invites/route.ts), so a replace says to send the new one.
 */
export function inviteCreatedText(replaced: boolean): string {
  return replaced ? "New invite link created. The old link no longer works, so send this one instead." : "Invite link created.";
}

/**
 * R59 new-customer L1: the invite read failed, so a link may be live. Making a
 * new one turns it off (invites/route.ts), so Create then uses the replace
 * wording and toast.
 */
export const INVITE_UNREAD_TEXT =
  "Couldn't read the current invite link, so a link you already sent may be active. Try again to see it. A new link turns off any old one.";

/** What a failed Create invite link says, from the answer it got. */
export function inviteFailureText(status: number, data: { error?: unknown } | null): string {
  return answerFailureText(status, data, INVITE_MAYBE_MADE_MESSAGE, "Couldn't create an invite link. Reload the page and try again.");
}

/**
 * R28 NN2: what a refused or unreadable answer says. The route's own sentence
 * when it gave one; an unreadable 5xx (a gateway's page) or 2xx may come
 * after the work was done, so `maybe`; any other refusal changed nothing.
 */
export function answerFailureText(status: number, data: { error?: unknown } | null, maybe: string, refused: string): string {
  const locked = undoLockedAnswer(data);
  if (locked) return locked;
  if (typeof data?.error === "string" && data.error) return data.error;
  if (status >= 500 || (status >= 200 && status < 300)) return maybe;
  return refused;
}

/*
 * R28 NN2 (new-customer L1 L2, client-journey L1, pages L1): each Team card
 * press may have gone through when its answer is lost, so each says what may
 * have happened and where to check. Leave and Delete workspace say to reload
 * first: a retry after it went through gets a 409 that isn't the reason.
 */
// R51 fix review L1: shown in an 8-second toast, so it names only the three
// places each link lives (the connect card here reads its link again itself).
// R52 pages-a L1: a second press is safe whatever the first did, and copying
// without one may hand out the old links, so the step leads with it, naming
// the button of the confirm dialog, which a failed press leaves open.
export const CLIENT_LINKS_MAYBE_REPLACED_MESSAGE = answerLostText(
  "the client links may have been replaced",
  "Press Make new links again, then copy each: Media, Queue, Connections.",
);
export const CLIENT_LINKS_MAYBE_OFF_MESSAGE = answerLostText(
  "the client links may have been turned off",
  "Reload this page to see.",
);
export const INVITE_MAYBE_REVOKED_MESSAGE = answerLostText(
  "the invite link may have been revoked",
  "Reload this page and check Invite link before you send it.",
);
export const LEAVE_MAYBE_LEFT_MESSAGE = answerLostText(
  "you may have left this workspace",
  "Reload this page first, and press Leave again only if you're still a member.",
);
export const MEMBER_MAYBE_REMOVED_MESSAGE = answerLostText("they may have been removed", "Reload this page and check Members.");
export const ROLE_MAYBE_CHANGED_MESSAGE = answerLostText("the role may have changed", "Reload this page and check Members.");
export const RENAME_MAYBE_SAVED_MESSAGE = answerLostText(
  "the new name may have been saved",
  "Reload this page to see the workspace's name.",
);
export const WORKSPACE_MAYBE_DELETED_MESSAGE = answerLostText(
  "this workspace may have been deleted",
  "Reload this page first, and try again only if the workspace is still there.",
);

/**
 * GET /api/workspaces/members/roster list item — member-safe route (SEC-1:
 * names + roles only, never emails/user ids). Consumed by `MemberView`.
 */
interface RosterEntry {
  name: string;
  role: WorkspaceRole;
}

/**
 * Locally-tracked invite metadata. Mirrors the union of what
 * `GET`/`POST /api/workspaces/invites` return: the GET always has
 * `createdAt`; the POST response doesn't, but since it's only ever read at
 * the moment of creation, "now" is filled in client-side (see `createInvite`)
 * and is never actually rendered — `freshUrl` takes over the display for
 * that state.
 */
interface InviteMeta {
  /** R78-E: sent back by Revoke; an answer from before it has none. */
  id?: string;
  expiresAt: string;
  createdAt: string;
}

/**
 * R78-E: Revoke's body: the id of the invite link shown, so only that link is
 * revoked (a co-owner's newer one stays on: the route answers LINK_REPLACED).
 */
export function inviteRevokeBody(workspaceId: string, invite: InviteMeta | null): { workspaceId: string; id?: string } {
  return invite?.id ? { workspaceId, id: invite.id } : { workspaceId };
}

/**
 * R79-O: Create's body: the invite link shown (`replacesId`, null for none),
 * so the route never turns off a newer link a co-owner made (it answers
 * LINK_REPLACED). After a failed read nothing is known, and a link from an
 * older answer has no id: none sent, as before.
 */
export function inviteCreateBody(
  workspaceId: string,
  invite: InviteMeta | null,
  unknown: boolean,
): { workspaceId: string; replacesId?: string | null } {
  if (unknown) return { workspaceId };
  if (invite === null) return { workspaceId, replacesId: null };
  return invite.id ? { workspaceId, replacesId: invite.id } : { workspaceId };
}

/** Why the invite link couldn't be read; `retry` when asking again may work. */
export type InviteReadFailure = { text: string; retry: boolean };

/**
 * The invite link read. R59 fix review L2: a refusal asking again can't change
 * (another tab's workspace, signed out, the role changed) says the members
 * list's sentence (readTeamList's readers) with no retry; a 5xx, an unreadable
 * body or no answer says INVITE_UNREAD_TEXT, with Try again.
 */
export async function readInviteLink(
  workspaceId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ invite: InviteMeta | null } | { failure: InviteReadFailure }> {
  const unread = { failure: { text: INVITE_UNREAD_TEXT, retry: true } };
  try {
    const response = await fetchOrNoAnswer(withWorkspaceId("/api/workspaces/invites", workspaceId), { method: "GET" }, fetchImpl);
    const refusal = await readWorkspaceRefusalText(response);
    if (refusal) return { failure: { text: refusal, retry: false } };
    if (response.status === 401) return { failure: { text: SIGNED_OUT_ERROR, retry: false } };
    if (response.status === 403) return { failure: { text: ROLE_CHANGED_MESSAGE, retry: false } };
    const data = (await response.json().catch(() => null)) as { invite?: InviteMeta | null } | null;
    return response.ok && data && data.invite !== undefined ? { invite: data.invite } : unread;
  } catch {
    return unread;
  }
}

/** The Team card's own sentence when its list can't be read. */
/**
 * R33 new-customer L3: true only when the loaded members list shows at most
 * one owner (the person themself). An unloaded or failed list says nothing.
 */
export function soleOwnerKnown(members: ReadonlyArray<{ role: string }> | null): boolean {
  return members !== null && members.filter((m) => m.role === "owner").length < 2;
}

/**
 * R35 client-journey L1: the line under a disabled Leave, or null when Leave
 * stays pressable (a co-owner exists, or the list hasn't loaded or failed, and
 * the route answers). The leave route's own rule; with one owner, that owner is
 * the caller (this view is for owners), so the other members are the non-owners.
 */
export function leaveBlockedText(
  members: ReadonlyArray<{ role: string }> | null,
  onlyWorkspace: boolean,
): string | null {
  if (!soleOwnerKnown(members) || members === null) return null;
  const otherMembers = members.filter((m) => m.role !== "owner").length;
  return soleOwnerLeaveStep(soleOwnerLeaveCase({ otherMembers, onlyWorkspace }));
}

/** R36 new-customer L2: the owner's own greyed Make member, with members to make owner. */
export const MAKE_MEMBER_BLOCKED_TITLE = "Make another member an owner with Make owner first.";

/**
 * The title on the only owner's own disabled Make member, from the Leave line's
 * rule (soleOwnerLeaveCase): with other members it names Make owner; alone
 * there is no one to make an owner, so no title (the Leave line says what to do).
 */
export function makeMemberBlockedTitle(
  members: ReadonlyArray<{ role: string }> | null,
  onlyWorkspace: boolean,
): string | undefined {
  if (!soleOwnerKnown(members) || members === null) return undefined;
  const otherMembers = members.filter((m) => m.role !== "owner").length;
  return soleOwnerLeaveCase({ otherMembers, onlyWorkspace }) === "sole_owner" ? MAKE_MEMBER_BLOCKED_TITLE : undefined;
}

/** R41 pages L3: shown with Retry, which reads the list again. */
export const MEMBERS_LOAD_FAILED_TEXT = "Couldn't load members. Try again in a moment.";
/** R41 review: the read got no answer at all. */
export const MEMBERS_LOAD_OFFLINE_TEXT =
  "We couldn't reach Vibe Socials to load the members. Check your connection and try again.";

/**
 * R32: the people of the workspace this page was drawn for (the roster or the
 * owners' list). A refusal (another tab switched) is the shared sentence,
 * never the other workspace's people.
 */
export async function readTeamList<T>(
  path: string,
  workspaceId: string,
  fetchImpl: typeof fetch = fetch,
  /** What a 403 says (the owners' list: the viewer's role changed in another tab). */
  { forbidden }: { forbidden?: string } = {},
): Promise<{ members: T[] } | { error: string }> {
  // R41 review: the reader and sentences of usePostJobs and useConnections.
  try {
    const response = await fetchOrNoAnswer(withWorkspaceId(path, workspaceId), { method: "GET" }, fetchImpl);
    const refusal = await readWorkspaceRefusalText(response);
    if (refusal) return { error: refusal };
    if (response.status === 401) return { error: SIGNED_OUT_ERROR };
    if (response.status === 403 && forbidden) return { error: forbidden };
    const data = (await response.json().catch(() => null)) as { members?: T[] } | null;
    return response.ok && Array.isArray(data?.members) ? { members: data.members } : { error: MEMBERS_LOAD_FAILED_TEXT };
  } catch (error) {
    return { error: isNoConnection(error) ? MEMBERS_LOAD_OFFLINE_TEXT : MEMBERS_LOAD_FAILED_TEXT };
  }
}

function formatDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return formatDisplayDate(date);
}

/** Computed on the server for owners: what deleting this workspace would remove. */
export interface WorkspaceDeletionInfo {
  memberCount: number;
  scheduledCount: number;
  /** The sentence the server would refuse with, or null when it is allowed. */
  refusal: string | null;
  /** An email change here can still be undone, so it waits until then (app/api/workspaces/ownerUndoWindow.ts). */
  undoLock?: { undoLock: UndoLockKind; until: string };
  /** S1: deleting cancels a paid plan (app/settings/paidPlans.ts). */
  paidPlan?: boolean;
}

interface TeamSectionProps {
  /**
   * The workspace this page was rendered for (F3). Rename, delete and the
   * invite link send it, and the routes refuse any other: the active
   * workspace is one cookie every tab shares.
   */
  workspaceId: string;
  role: WorkspaceRole;
  workspaceName: string;
  deletion?: WorkspaceDeletionInfo | null;
  /** Whether this is the owner's only workspace (isOnlyWorkspace, from Settings): words Leave's line. */
  onlyWorkspace?: boolean;
}

/**
 * Settings → Team card (design doc §7). Owners get full management (rename,
 * invite link, member list + removal); members get a read-only summary.
 */
/**
 * R5-security L1: the toast after "Make new client links", from POST
 * /api/workspaces/client-links's answer. The upload link is copied on the
 * Media page and the review link on the Queue page; R6 M2: the connect link
 * under Connections (remounted with the new link, client-links-refresh.tsx).
 */
export function clientLinksReplacedMessage(answer: unknown): string {
  const made = (answer ?? {}) as {
    uploadLink?: unknown;
    reviewLink?: unknown;
    connectLink?: unknown;
    connectLinkTurnedOff?: unknown;
  };
  const places = [
    made.uploadLink ? { name: "upload", where: "on the Media page" } : null,
    made.reviewLink ? { name: "review", where: "on the Queue page" } : null,
    made.connectLink ? { name: "connect", where: "under Connections" } : null,
  ].filter((place): place is { name: string; where: string } => place !== null);

  const sentences: string[] = [];
  if (places.length > 1) {
    const parts = places.map((place) => `the ${place.name} link ${place.where}`);
    sentences.push(
      `New client links are on and the old ones no longer work. Copy ${listOf(parts)}, and send them to your client.`,
    );
  } else if (places.length === 1) {
    const [place] = places;
    sentences.push(
      `A new client ${place.name} link is on and the old one no longer works. Copy it ${place.where} and send it to your client.`,
    );
  }
  if (made.connectLinkTurnedOff === true) {
    sentences.push(
      "The client connect link is off: none of its platforms can be connected here any more. Make a new one under Connections if you need it.",
    );
  }
  return sentences.length > 0 ? sentences.join(" ") : "No client link was on, so there was nothing to replace.";
}

function listOf(items: string[]): string {
  return items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

/** GET /api/workspaces/client-links: which client links are on, and whether the plan includes them. */
export interface ClientLinksState {
  /** The plan itself has client links, its ended state aside (R23 security L1). */
  included: boolean;
  on: { upload: boolean; review: boolean; connect: boolean };
  /** The connect link is on, but its maker is no longer an owner: it works for nobody. */
  connectStopped: boolean;
  /**
   * R22 client-journey L1: the workspace is blocked (paused, or an ended trial
   * or plan), so no client link works and none can be made; the panel's sentence.
   */
  workspaceBlocked?: string;
  /** II1 review: what blocks it; an ended trial or plan comes back only on Growth or Pro. */
  workspaceBlockedBy?: ClientLinkBlockKind;
}

/**
 * R25 new-customer L2: the members route answers 404 with `gone: true` when
 * the person is no longer in the workspace, so the card can drop their row.
 */
export function memberIsGone(status: number, body: unknown): boolean {
  return status === 404 && typeof body === "object" && body !== null && (body as { gone?: unknown }).gone === true;
}

/**
 * KK3 follow-up: a role change found the person's role already changed by
 * another owner (409 `roleChanged`). They are still here: the row stays and the
 * dialog closes, and the toast says to reload.
 */
export function memberRoleChanged(status: number, body: unknown): boolean {
  return (
    status === 409 && typeof body === "object" && body !== null && (body as { roleChanged?: unknown }).roleChanged === true
  );
}

/**
 * The toast after a demotion, from the links' state read after it (Check 4):
 * it names only the links that still work, says when the connect link has
 * stopped, and points to the button. R6-client-journey L3: after demoting
 * yourself only "Role updated.", as the button went with your ownership.
 */
/**
 * R9-client-journey L1: a demotion turns off the invite links the demoted
 * owner made (PATCH answers `joinLinksRevoked`). There is one active link per
 * workspace, so any turned off is the one the card shows: it goes, as on removal.
 */
export function demotionOutcome(body: unknown): MemberRemovalOutcome {
  const revoked =
    typeof body === "object" && body !== null && !Array.isArray(body)
      ? (body as { joinLinksRevoked?: unknown }).joinLinksRevoked
      : undefined;
  return memberRemovalOutcome({ invitesRevoked: revoked });
}

/**
 * R111-A: a demotion while approval is on holds the person's scheduled posts
 * nobody approved (PATCH answers `postsHeld`). The sentence that tells the
 * owner, naming the person (`who`) or, after demoting yourself (null), "your".
 * Null when none were held or the answer can't be read.
 */
export function postsHeldNotice(body: unknown, who: string | null): string | null {
  const held =
    typeof body === "object" && body !== null && !Array.isArray(body)
      ? (body as { postsHeld?: unknown }).postsHeld
      : undefined;
  if (typeof held !== "number" || !Number.isInteger(held) || held < 1) return null;
  const wait = held === 1 ? "waits" : "wait";
  return who === null
    ? `${held} of your scheduled ${held === 1 ? "post" : "posts"} now ${wait} for an owner's approval in the Queue.`
    : `${held} scheduled ${held === 1 ? "post" : "posts"} by ${who} now ${wait} for an owner's approval in the Queue.`;
}

export function demotedMessage(links: ClientLinksState | null, self = false): string {
  if (self || !links) return "Role updated.";
  // HH1 review: on a plan without client links the plan is the lasting reason, so its wording wins.
  if (links.workspaceBlocked && links.included) return blockedDemotedMessage(links, links.workspaceBlocked);
  if (!links.included) return "Role updated.";
  const working = [
    links.on.upload ? "upload" : null,
    links.on.review ? "review" : null,
    links.on.connect && !links.connectStopped ? "connect" : null,
  ].filter((name): name is string => name !== null);
  const stopped = links.on.connect && links.connectStopped;
  if (working.length === 0 && !stopped) return "Role updated.";

  const sentences = ["Role updated."];
  if (working.length > 0) {
    sentences.push(
      working.length > 1
        ? `They could copy the client ${listOf(working)} links, which still work.`
        : `They could copy the client ${working[0]} link, which still works.`,
    );
  }
  if (stopped) {
    sentences.push(
      "The client connect link has stopped working, because the owner who made it is no longer an owner.",
    );
  }
  const replaced = working.length + (stopped ? 1 : 0);
  sentences.push(
    working.length === 0
      ? "Press Make new client links below to give your client a new one."
      : `Press Make new client links below to replace ${replaced > 1 ? "them" : "it"}.`,
  );
  return sentences.join(" ");
}

/**
 * R22 client-journey L1: while blocked, none of the links works, but the copies
 * the former owner kept work again when the block ends; new ones can't be made,
 * so the toast points to Turn off. A stopped connect link alone leaves nothing
 * to turn off (as on a plan without client links).
 */
function blockedDemotedMessage(links: ClientLinksState, blocked: string): string {
  const held = [
    links.on.upload ? "upload" : null,
    links.on.review ? "review" : null,
    links.on.connect && !links.connectStopped ? "connect" : null,
  ].filter((name): name is string => name !== null);
  if (held.length === 0) return "Role updated.";
  const one = held.length === 1;
  return [
    "Role updated.",
    one ? `They could copy the client ${held[0]} link.` : `They could copy the client ${listOf(held)} links.`,
    blocked,
    `${one ? "The copy they kept" : "The copies they kept"} will work again ${copiesWorkAgainWhen(links.workspaceBlockedBy)}.`,
    "Press Turn off client links below to stop that.",
  ].join(" ");
}

/** R6 L2: the button is offered only with something to replace, on a plan that includes client links. */
export function clientLinksButtonShown(state: ClientLinksState | null): boolean {
  return !!state && !state.workspaceBlocked && state.included && (state.on.upload || state.on.review || state.on.connect);
}

/**
 * R7-pages L3: on a plan without client links they are paused, not off, and
 * a replace is refused; "Turn off client links" is offered instead while one
 * is on, so a former owner's copies can't come back with the plan.
 */
export function clientLinksTurnOffShown(state: ClientLinksState | null): boolean {
  return !!state && (!!state.workspaceBlocked || !state.included) && (state.on.upload || state.on.review || state.on.connect);
}

/**
 * The toast after Turn off. R23 new-customer L1: while blocked on a plan with
 * client links the plan is not the reason they were paused, so it doesn't
 * name it.
 */
export function clientLinksTurnedOffMessage(state: ClientLinksState | null): string {
  const tail = state?.workspaceBlocked && state.included ? "even once the workspace is active again" : "even if the plan changes";
  return `Client links are off. Nobody can use the old ones, ${tail}.`;
}

/** The links' state, or null when it can't be read (no button then). */
async function fetchClientLinks(workspaceId: string, fetchImpl: typeof fetch = fetch): Promise<ClientLinksState | null> {
  try {
    const response = await fetchImpl(`/api/workspaces/client-links?workspaceId=${encodeURIComponent(workspaceId)}`);
    const data = (await response.json().catch(() => null)) as ClientLinksState | null;
    return response.ok && data?.on ? data : null;
  } catch {
    return null;
  }
}

export { CLIENT_LINKS_REPLACED_EVENT } from "./client-links-refresh";

/**
 * R6 review low 2: reads the links' state again each time the connect link
 * card on this page makes, replaces or turns off its link, so the button shows
 * or hides without a reload. Its own replace is not read again: the answer
 * already says what is on. Answers the unsubscribe.
 */
export function watchClientLinks(
  workspaceId: string,
  onState: (state: ClientLinksState | null) => void,
  fetchImpl: typeof fetch = fetch,
): () => void {
  return subscribeClientLinksReplaced((source) => {
    if (source !== "connect-link") return;
    void fetchClientLinks(workspaceId, fetchImpl).then(onState);
  });
}

/**
 * POST /api/workspaces/client-links. Answers the route's answer, after
 * `announce` (Check 3: the connect link card on this page reads its new link);
 * throws an Error whose message the person can act on, announcing nothing.
 */
export async function requestClientLinksReplace(
  fetchImpl: typeof fetch,
  workspaceId: string,
  announce: () => void = announceClientLinksReplaced,
): Promise<{ uploadLink?: unknown; reviewLink?: unknown; connectLink?: unknown; connectLinkTurnedOff?: unknown }> {
  let response: Response;
  try {
    response = await fetchOrNoAnswer(
      "/api/workspaces/client-links",
      { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ workspaceId }) },
      fetchImpl,
    );
  } catch {
    // The route replaces the links before it answers: they may be new now,
    // so the other link cards on this page read theirs again.
    announce();
    throw new Error(CLIENT_LINKS_MAYBE_REPLACED_MESSAGE);
  }
  const data = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  if (!response.ok) {
    const text = answerFailureText(
      response.status,
      data,
      CLIENT_LINKS_MAYBE_REPLACED_MESSAGE,
      CLIENT_LINKS_NOT_MADE_MESSAGE,
    );
    if (text === CLIENT_LINKS_MAYBE_REPLACED_MESSAGE) announce();
    throw new Error(text);
  }
  announce();
  // R51 client-journey L1: an OK answer that can't be read is a lost answer,
  // as on Connections, Queue and Media. The links were replaced, so it must
  // not read as "nothing was on" and mark them all off. Every answer names
  // uploadLink (null when it was off), so one without it wasn't read either.
  if (data === null || typeof data !== "object" || Array.isArray(data) || !("uploadLink" in data)) {
    throw new Error(CLIENT_LINKS_MAYBE_REPLACED_MESSAGE);
  }
  return data;
}

/**
 * DELETE /api/workspaces/client-links: turns every client link off, on any
 * plan. Then `announce`, as after a replace; throws an Error whose message
 * the person can act on, announcing nothing.
 */
export async function requestClientLinksTurnOff(
  fetchImpl: typeof fetch,
  workspaceId: string,
  announce: () => void = announceClientLinksReplaced,
): Promise<void> {
  let response: Response;
  try {
    response = await fetchOrNoAnswer(
      "/api/workspaces/client-links",
      { method: "DELETE", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ workspaceId }) },
      fetchImpl,
    );
  } catch {
    announce();
    throw new Error(CLIENT_LINKS_MAYBE_OFF_MESSAGE);
  }
  if (!response.ok) {
    const data = (await response.json().catch(() => null)) as Record<string, unknown> | null;
    const text = answerFailureText(
      response.status,
      data,
      CLIENT_LINKS_MAYBE_OFF_MESSAGE,
      "Couldn't turn off the client links. Reload the page and try again.",
    );
    if (text === CLIENT_LINKS_MAYBE_OFF_MESSAGE) announce();
    throw new Error(text);
  }
  announce();
}

/**
 * The Client links block of the owners' Team card. "Make new client links"
 * asks first (R6 L2); on a plan without client links "Turn off client
 * links" does (R7-pages L3). `onReplace` and `onTurnOff` follow the
 * ConfirmDialog contract: they throw to keep the dialog open.
 */
export function ClientLinksPanel({
  state,
  onReplace,
  onTurnOff,
}: {
  state: ClientLinksState | null;
  onReplace: () => Promise<void>;
  onTurnOff: () => Promise<void>;
}) {
  const [confirmOpen, setConfirmOpen] = useState(false);
  if (clientLinksTurnOffShown(state)) {
    // The plan's wording wins on a plan without client links (HH1 review).
    const blocked = state?.included ? state.workspaceBlocked : undefined;
    return (
      <div className="flex flex-col gap-2 border-t border-border pt-6">
        <h3 className="text-sm font-medium text-foreground">Client links</h3>
        {blocked ? (
          <p className="text-sm text-muted-foreground">
            {blocked} Copies kept by someone who stopped being an owner will work again{" "}
            {copiesWorkAgainWhen(state?.workspaceBlockedBy)}. Turning them off stops that.
          </p>
        ) : (
          <p className="text-sm text-muted-foreground">
            Client links are paused, because this workspace&apos;s plan doesn&apos;t include them. Copies kept by
            someone who stopped being an owner would work again if the plan changes to one with client links. Turning
            them off stops that.
          </p>
        )}
        <div>
          <Button size="sm" variant="outline" onClick={() => setConfirmOpen(true)}>
            Turn off client links
          </Button>
        </div>
        <ConfirmDialog
          open={confirmOpen}
          onOpenChange={setConfirmOpen}
          destructive
          title="Turn off client links?"
          description={`The client upload, review and connect links stop working for good, including any copies a former owner kept. You can make new ones ${blocked ? "once client links work again" : "on a plan with client links"}.`}
          confirmText="Turn off"
          onConfirm={onTurnOff}
          unreachableText={CLIENT_LINKS_MAYBE_OFF_MESSAGE}
        />
      </div>
    );
  }
  if (!clientLinksButtonShown(state)) return null;
  return (
    <div className="flex flex-col gap-2 border-t border-border pt-6">
      <h3 className="text-sm font-medium text-foreground">Client links</h3>
      <p className="text-sm text-muted-foreground">
        Someone who stops being an owner can still use the client upload, review and connect links they copied. New
        links stop the old ones working.
      </p>
      <div>
        <Button size="sm" variant="outline" onClick={() => setConfirmOpen(true)}>
          Make new client links
        </Button>
      </div>
      <ConfirmDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        destructive
        title="Make new client links?"
        description="The client links that are on stop working, including any copies a former owner kept. Send your client the new ones afterwards."
        confirmText="Make new links"
        onConfirm={onReplace}
        unreachableText={CLIENT_LINKS_MAYBE_REPLACED_MESSAGE}
      />
    </div>
  );
}

export function TeamSection({ workspaceId, role, workspaceName, deletion, onlyWorkspace = false }: TeamSectionProps) {
  if (role !== "owner") {
    return <MemberView workspaceId={workspaceId} workspaceName={workspaceName} />;
  }
  return (
    <OwnerView
      workspaceId={workspaceId}
      workspaceName={workspaceName}
      deletion={deletion ?? null}
      onlyWorkspace={onlyWorkspace}
    />
  );
}

/**
 * Uses the member-safe `GET /api/workspaces/members/roster` (SEC-1 — a
 * member's teammates' emails and user ids are workspace-internal data, so
 * this route returns display names + roles only; the owner-only
 * `GET /api/workspaces/members` above is the full variant). Renders the
 * workspace name, the explanatory line, and the roster list.
 *
 * Task 8 plan amendment adds "Leave workspace" (design §1 — member-only; an
 * owner never sees this view at all, so the sole-owner-can't-leave rule
 * needs no UI check here, only the API's own 400).
 */
function MemberView({ workspaceId, workspaceName }: { workspaceId: string; workspaceName: string }) {
  const toast = useToast();
  const [leaveOpen, setLeaveOpen] = useState(false);

  // --- Roster (GET /api/workspaces/members/roster) ---
  const [roster, setRoster] = useState<RosterEntry[] | null>(null);
  const [rosterLoading, setRosterLoading] = useState(true);
  const [rosterError, setRosterError] = useState<string | null>(null);
  // Bumped by Retry, so the read runs again.
  const [rosterAttempt, setRosterAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;
    void readTeamList<RosterEntry>("/api/workspaces/members/roster", workspaceId).then((read) => {
      if (cancelled) return;
      if ("members" in read) setRoster(read.members);
      else setRosterError(read.error);
      setRosterLoading(false);
    });
    return () => {
      cancelled = true;
    };
  }, [workspaceId, rosterAttempt]);

  // ConfirmDialog contract: throw to keep the dialog open on failure (the
  // error is already surfaced via toast here, mirrors revokeInvite/
  // confirmRemove below).
  const handleLeave = useCallback(async () => {
    const response = await fetchOrNoAnswer("/api/workspaces/leave", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ workspaceId }),
    });
    if (!response.ok) {
      const data = (await response.json().catch(() => null)) as { error?: string } | null;
      toast.error(answerFailureText(response.status, data, LEAVE_MAYBE_LEFT_MESSAGE, "Couldn't leave the workspace."));
      throw new ConfirmFailureShown("LEAVE_FAILED");
    }
    toast.success("Left the workspace.");
    // The route moved the active workspace; R15: a full load of this page, so the
    // top bar and the banner (read once per page load) follow it.
    dropLeaveGuards();
    afterWorkspaceChange();
  }, [toast, workspaceId]);

  return (
    <Card className="p-6">
      <h3 className="text-base font-semibold text-foreground">{workspaceName}</h3>
      <p className="mt-1 text-sm text-muted-foreground">
        Only the workspace owner can manage members.
      </p>

      <div className="mt-4 flex flex-col gap-2 border-t border-border pt-4">
        <h4 className="text-sm font-medium text-foreground">Members</h4>
        {/* R30 lead review: this view comes and goes, so the line is read through the announcer. */}
        <AnnouncedText className="sr-only" text={rosterLoading ? "Loading members…" : ""} />
        {rosterLoading ? (
          <>
            <div className="flex flex-col gap-2" aria-hidden>
              <Skeleton className="h-8 w-full" />
              <Skeleton className="h-8 w-full" />
            </div>
          </>
        ) : rosterError ? (
          // R41 pages L3: announced, as every load error.
          <Alert variant="danger">
            <LoadError
              message={rosterError}
              onRetry={() => {
                setRosterError(null);
                setRosterLoading(true);
                setRosterAttempt((attempt) => attempt + 1);
              }}
            />
          </Alert>
        ) : roster && roster.length > 0 ? (
          <ul className="divide-y divide-border">
            {roster.map((entry, index) => (
              <li
                key={`${entry.name}-${index}`}
                className="flex items-center justify-between gap-3 py-2"
              >
                <p className="truncate text-sm text-foreground">{entry.name}</p>
                <Badge variant={entry.role === "owner" ? "default" : "secondary"}>
                  {entry.role === "owner" ? "Owner" : "Member"}
                </Badge>
              </li>
            ))}
          </ul>
        ) : null}
      </div>

      <div className="mt-4 border-t border-border pt-4">
        <Button
          size="sm"
          variant="ghost"
          className="text-destructive hover:bg-destructive/10 hover:text-destructive"
          onClick={() => setLeaveOpen(true)}
        >
          Leave workspace
        </Button>
      </div>

      <ConfirmDialog
        open={leaveOpen}
        onOpenChange={setLeaveOpen}
        destructive
        title="Leave this workspace?"
        description="You'll lose access to its accounts and posts. Your own account keeps working."
        confirmText="Leave"
        onConfirm={handleLeave}
        unreachableText={LEAVE_MAYBE_LEFT_MESSAGE}
      />
    </Card>
  );
}

function OwnerView({
  workspaceId,
  workspaceName,
  deletion,
  onlyWorkspace,
}: {
  workspaceId: string;
  workspaceName: string;
  deletion: WorkspaceDeletionInfo | null;
  onlyWorkspace: boolean;
}) {
  const router = useRouter();
  const toast = useToast();
  // Own user id — next-auth populates `session.user.id` via the jwt/session
  // callbacks (lib/auth.ts), typed loosely there so cast here too. Used only to
  // tell a SELF-demotion (owner steps down to member) from demoting another
  // owner: the former must re-render the whole card as MemberView.
  const { data: session } = useSession();
  const currentUserId = (session?.user as { id?: string } | undefined)?.id ?? null;

  // --- Rename (PATCH /api/workspaces/active) ---
  const [name, setName] = useState(workspaceName);
  const [savedName, setSavedName] = useState(workspaceName);
  const [savingName, setSavingName] = useState(false);

  const saveNameRef = useRef<HTMLButtonElement>(null);
  const nameFieldRef = useRef<HTMLInputElement>(null);

  const handleSaveName = useCallback(async () => {
    if (!workspaceNameSavable(name, savedName)) return;
    // R45 new-customer L1: as every counted field, a name the route would refuse is not sent.
    const refused = refuseOverLimit(
      [
        {
          text: name,
          max: WORKSPACE_NAME_MAX_LENGTH,
          count: (typed) => workspaceNameToSave(typed).length,
          sentence: WORKSPACE_NAME_TOO_LONG_TEXT,
          field: nameFieldRef.current,
        },
      ],
      (sentence) => toast.error(sentence),
    );
    if (refused) return;
    const trimmed = workspaceNameToSave(name);
    setSavingName(true);
    try {
      const response = await fetchOrNoAnswer("/api/workspaces/active", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: trimmed, workspaceId }),
      });
      const data = (await response.json().catch(() => null)) as { error?: string; name?: unknown } | null;
      if (!response.ok) {
        toast.error(answerFailureText(response.status, data, RENAME_MAYBE_SAVED_MESSAGE, "Couldn't rename workspace."));
        return;
      }
      // The field shows the name as stored, so Save goes quiet until it changes.
      const stored = typeof data?.name === "string" ? data.name : trimmed;
      // R27 MM3: Save is disabled once the name is stored; focus moves on (the name field).
      focusAfterPress(saveNameRef.current);
      setSavedName(stored);
      setName(stored);
      toast.success("Workspace renamed.");
      // R16 L1: the active workspace stays, so no full load, which threw away
      // unsaved typing on Settings and a freshly shown invite or connect link.
      // The server parts re-render; the account menu hears the announce and
      // reads the new name.
      router.refresh();
      announceWorkspaceChange();
    } catch (error) {
      const text = confirmFailureText(error, RENAME_MAYBE_SAVED_MESSAGE);
      if (text) toast.error(text);
    } finally {
      setSavingName(false);
    }
  }, [name, router, savedName, toast, workspaceId]);

  // --- Invite link (GET/POST/DELETE /api/workspaces/invites) ---
  const [invite, setInvite] = useState<InviteMeta | null>(null);
  const [freshUrl, setFreshUrl] = useState<string | null>(null);
  const [inviteLoading, setInviteLoading] = useState(true);
  // R59 new-customer L1: the read failed, so whether a link is live isn't known.
  const [inviteReadFailure, setInviteReadFailure] = useState<InviteReadFailure | null>(null);
  const inviteUnknown = inviteReadFailure !== null;
  // Bumped by Try again, so the read runs again.
  const [inviteAttempt, setInviteAttempt] = useState(0);
  const [inviteBusy, setInviteBusy] = useState(false);
  const [revokeOpen, setRevokeOpen] = useState(false);
  // R100-P: a new invite link (it can't be shown again) until it is copied, or a
  // typed name not yet saved, asks before a leave or a full load (Settings'
  // saves refresh the page). The question names the link while it holds one.
  const [copiedUrl, setCopiedUrl] = useState<string | null>(null);
  const linkUncopied = freshUrl !== null && freshUrl !== copiedUrl;
  const nameUnsaved = workspaceNameToSave(name) !== workspaceNameToSave(savedName);
  useLeaveWarning(
    linkUncopied || nameUnsaved ? "all" : "none",
    linkUncopied ? SETTINGS_INVITE_LEAVE_MESSAGE : SETTINGS_LEAVE_MESSAGE,
  );

  useEffect(() => {
    let cancelled = false;
    (async () => {
      // R32: the page's workspace; a refusal leaves the link unknown, as any failure does.
      const read = await readInviteLink(workspaceId);
      if (cancelled) return;
      if ("invite" in read) {
        setInvite(read.invite);
        setInviteReadFailure(null);
      } else {
        setInviteReadFailure(read.failure);
      }
      setInviteLoading(false);
    })();
    return () => {
      cancelled = true;
    };
  }, [workspaceId, inviteAttempt]);

  const copyInviteRef = useRef<HTMLButtonElement>(null);

  const createInvite = useCallback(async (event?: MouseEvent<HTMLElement>) => {
    const pressed = event?.currentTarget ?? null;
    // An unread link may be live, and making one turns it off.
    const replaced = invite !== null || inviteUnknown;
    setInviteBusy(true);
    try {
      const response = await fetchOrNoAnswer("/api/workspaces/invites", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(inviteCreateBody(workspaceId, invite, inviteUnknown)),
      });
      const data = (await response.json().catch(() => null)) as
        | { url?: string; expiresAt?: string; id?: unknown; error?: string; code?: unknown }
        | null;
      if (response.status === 409 && data?.code === "LINK_REPLACED") {
        // R79-O: a co-owner made a new link meanwhile; it stays on. The card
        // reads the link again to show it.
        toast.error(data.error ?? "A newer invite link was made since this page loaded. Check the link shown now.");
        setFreshUrl(null);
        setInviteAttempt((attempt) => attempt + 1);
        return;
      }
      if (!response.ok || !data?.url || !data.expiresAt) {
        toast.error(inviteFailureText(response.status, data));
        // R79-O fix round 1: a 5xx may follow the new link: read it, so the
        // next press does not call the owner's own link "a newer" one.
        if (response.status >= 500) setInviteAttempt((attempt) => attempt + 1);
        return;
      }
      // R27 MM3: "Create invite link" is replaced by the new link; focus goes to its Copy button.
      focusAfterPress(pressed, () => copyInviteRef.current);
      setFreshUrl(data.url);
      setInvite({
        ...(typeof data.id === "string" ? { id: data.id } : {}),
        expiresAt: data.expiresAt,
        createdAt: new Date().toISOString(),
      });
      setInviteReadFailure(null);
      toast.success(inviteCreatedText(replaced));
    } catch (error) {
      const text = confirmFailureText(error, INVITE_MAYBE_MADE_MESSAGE);
      if (text) toast.error(text);
      // R79-O fix round 1: no answer may still have made the link: read it again (as above).
      setInviteAttempt((attempt) => attempt + 1);
    } finally {
      setInviteBusy(false);
    }
  }, [invite, inviteUnknown, toast, workspaceId]);

  // ConfirmDialog contract: throw to keep the dialog open on failure (the
  // error is already surfaced via toast here).
  const revokeInvite = useCallback(async () => {
    const response = await fetchOrNoAnswer("/api/workspaces/invites", {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(inviteRevokeBody(workspaceId, invite)),
    });
    if (!response.ok) {
      // A 409 says another tab switched workspace; show the route's sentence.
      const data = (await response.json().catch(() => null)) as { error?: string; code?: unknown } | null;
      if (response.status === 409 && data?.code === "LINK_REPLACED") {
        // R78-E: a co-owner made a new link meanwhile; it stays on. The dialog
        // closes and the card reads the link again to show it.
        toast.error(data.error ?? "This invite link was already replaced. Check the link shown now.");
        setFreshUrl(null);
        setInviteAttempt((attempt) => attempt + 1);
        return;
      }
      toast.error(answerFailureText(response.status, data, INVITE_MAYBE_REVOKED_MESSAGE, "Couldn't revoke the invite link."));
      throw new ConfirmFailureShown("REVOKE_FAILED");
    }
    setInvite(null);
    setFreshUrl(null);
    setInviteReadFailure(null);
    toast.success("Invite link revoked.");
  }, [invite, toast, workspaceId]);

  async function copyInviteUrl() {
    if (!freshUrl) return;
    try {
      await navigator.clipboard.writeText(freshUrl);
      setCopiedUrl(freshUrl);
      toast.success("Invite link copied.");
    } catch {
      toast.error("Couldn't copy the link. Copy it manually instead.");
    }
  }

  // --- Members (GET /api/workspaces/members, DELETE .../[userId]) ---
  const [members, setMembers] = useState<Member[] | null>(null);
  const [membersLoading, setMembersLoading] = useState(true);
  const [membersError, setMembersError] = useState<string | null>(null);
  // Bumped by Retry, so the read runs again.
  const [membersAttempt, setMembersAttempt] = useState(0);
  const [removeTarget, setRemoveTarget] = useState<Member | null>(null);
  const [promoteTarget, setPromoteTarget] = useState<Member | null>(null);
  const [demoteTarget, setDemoteTarget] = useState<Member | null>(null);
  const [leaveOpen, setLeaveOpen] = useState(false);
  const [clientLinks, setClientLinks] = useState<ClientLinksState | null>(null);

  // R6 L2: whether "Make new client links" has anything to replace. When it
  // can't be read there is no button; each link's own Replace still works.
  useEffect(() => {
    let cancelled = false;
    const show = (state: ClientLinksState | null) => {
      if (!cancelled) setClientLinks(state);
    };
    void fetchClientLinks(workspaceId).then(show);
    const stop = watchClientLinks(workspaceId, show);
    return () => {
      cancelled = true;
      stop();
    };
  }, [workspaceId]);

  useEffect(() => {
    let cancelled = false;
    void readTeamList<Member>("/api/workspaces/members", workspaceId, fetch, { forbidden: ROLE_CHANGED_MESSAGE }).then((read) => {
      if (cancelled) return;
      if ("members" in read) setMembers(read.members);
      else setMembersError(read.error);
      setMembersLoading(false);
    });
    return () => {
      cancelled = true;
    };
  }, [workspaceId, membersAttempt]);

  // R36 new-customer L1 + lead review: every change to the loaded list goes
  // through here. Settings works out what Delete account and Delete this
  // workspace would refuse on the server, so its server parts re-render with
  // the new members (the card keeps its state, open dialogs their typing).
  const changeMembers = useCallback(
    (update: (prev: Member[] | null) => Member[] | null) => {
      setMembers(update);
      router.refresh();
    },
    [router],
  );

  // R25 new-customer L2: someone who already left (another owner removed them,
  // or they left) goes from the list; the route's answer says so.
  const dropMember = useCallback(
    (userId: string) => {
      changeMembers((prev) => (prev ? prev.filter((m) => m.userId !== userId) : prev));
    },
    [changeMembers],
  );

  // ConfirmDialog contract: a refusal it toasted is thrown as
  // ConfirmFailureShown; a request that never left is said by the dialog.
  const confirmRemove = useCallback(async () => {
    if (!removeTarget) return;
    const response = await fetchOrNoAnswer(`/api/workspaces/members/${removeTarget.userId}`, {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ workspaceId }),
    });
    if (!response.ok) {
      const data = (await response.json().catch(() => null)) as { error?: string } | null;
      toast.error(answerFailureText(response.status, data, MEMBER_MAYBE_REMOVED_MESSAGE, "Couldn't remove that member."));
      if (memberIsGone(response.status, data)) {
        dropMember(removeTarget.userId);
        return;
      }
      if (memberRoleChanged(response.status, data)) return;
      throw new ConfirmFailureShown("REMOVE_FAILED");
    }
    changeMembers((prev) => (prev ? prev.filter((m) => m.userId !== removeTarget.userId) : prev));
    toast.success(`Removed ${personLabel(removeTarget, true)}.`);

    // The server revokes the workspace's active invite links on removal (so the
    // removed member can't rejoin with the link they hold): drop the link we're
    // displaying — it's dead — and tell the owner to create a fresh one.
    const outcome = memberRemovalOutcome(await response.json().catch(() => null));
    // R60 pages-b L1: no invite link is active after a removal, so an unread
    // one no longer "may be active".
    setInviteReadFailure(null);
    if (outcome.clearInvite) {
      setInvite(null);
      setFreshUrl(null);
    }
    if (outcome.notice) {
      toast.info(outcome.notice);
    }
  }, [changeMembers, dropMember, removeTarget, toast, workspaceId]);

  // ConfirmDialog contract: throw to keep the dialog open on failure. Promote
  // member -> owner only ever ADDS an owner, so patch local state in place
  // (never a self-transition out of OwnerView — the caller's own row is an
  // owner row, which shows "Make member", not "Make owner").
  const confirmPromote = useCallback(async () => {
    if (!promoteTarget) return;
    const response = await fetchOrNoAnswer(`/api/workspaces/members/${promoteTarget.userId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ role: "owner", workspaceId }),
    });
    if (!response.ok) {
      const data = (await response.json().catch(() => null)) as { error?: string } | null;
      toast.error(answerFailureText(response.status, data, ROLE_MAYBE_CHANGED_MESSAGE, "Couldn't update that member's role."));
      if (memberIsGone(response.status, data)) {
        dropMember(promoteTarget.userId);
        return;
      }
      if (memberRoleChanged(response.status, data)) return;
      throw new ConfirmFailureShown("PROMOTE_FAILED");
    }
    changeMembers((prev) =>
      prev
        ? prev.map((m): Member => (m.userId === promoteTarget.userId ? { ...m, role: "owner" } : m))
        : prev,
    );
    toast.success("Role updated.");
  }, [changeMembers, dropMember, promoteTarget, toast, workspaceId]);

  // ConfirmDialog contract: throw to keep the dialog open on failure. Demote
  // owner -> member. Demoting YOURSELF drops you out of OwnerView, so on that
  // branch refresh the route (the server now resolves role="member" and the
  // card re-renders as MemberView) instead of patching local state, and
  // announce it for the top bar. The server enforces the >=1-owner invariant, so a
  // last-owner demote is refused there and surfaced via toast.
  const confirmDemote = useCallback(async () => {
    if (!demoteTarget) return;
    const response = await fetchOrNoAnswer(`/api/workspaces/members/${demoteTarget.userId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ role: "member", workspaceId }),
    });
    if (!response.ok) {
      const data = (await response.json().catch(() => null)) as { error?: string } | null;
      toast.error(answerFailureText(response.status, data, ROLE_MAYBE_CHANGED_MESSAGE, "Couldn't update that member's role."));
      if (memberIsGone(response.status, data)) {
        dropMember(demoteTarget.userId);
        return;
      }
      if (memberRoleChanged(response.status, data)) return;
      throw new ConfirmFailureShown("DEMOTE_FAILED");
    }
    const answer: unknown = await response.json().catch(() => null);
    // R111-A: their scheduled posts approval now holds, if any.
    const heldNotice = postsHeldNotice(
      answer,
      demoteTarget.userId === currentUserId ? null : personLabel(demoteTarget, true),
    );
    if (demoteTarget.userId === currentUserId) {
      toast.success(demotedMessage(null, true));
      if (heldNotice) toast.info(heldNotice);
      router.refresh();
      // R16 L2: the banner reads its status again, so the owner-only trial and
      // plan line goes; the menu reads the new role.
      announceWorkspaceChange();
      return;
    }
    const revoked = demotionOutcome(answer);
    if (revoked.clearInvite) {
      setInvite(null);
      setFreshUrl(null);
      // R60 pages-b L1: the one active link was turned off, so it is no longer unknown.
      setInviteReadFailure(null);
    }
    // R32 client-journey L5: a connect link they made stopped with their role;
    // the connect link card reads its link only when mounted, so it is told.
    announceClientLinksReplaced("team");
    // Check 4: read the links after the demotion, so the toast names only the
    // ones that really still work (a connect link they made has stopped).
    const links = await fetchClientLinks(workspaceId);
    if (links) setClientLinks(links);
    toast.success(demotedMessage(links));
    if (revoked.notice) toast.info(revoked.notice);
    if (heldNotice) toast.info(heldNotice);
    changeMembers((prev) =>
      prev
        ? prev.map((m): Member => (m.userId === demoteTarget.userId ? { ...m, role: "member" } : m))
        : prev,
    );
  }, [changeMembers, demoteTarget, currentUserId, dropMember, router, toast, workspaceId]);

  // R5-security L1: one press, after a confirm (R6 L2), replaces every client
  // link that is on. ConfirmDialog contract: throw to keep the dialog open.
  const replaceClientLinks = useCallback(async () => {
    let made;
    try {
      made = await requestClientLinksReplace(fetch, workspaceId);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : CLIENT_LINKS_MAYBE_REPLACED_MESSAGE);
      // client-journey L1: the panel shows what is on now, not what it last read.
      void fetchClientLinks(workspaceId).then((links) => links && setClientLinks(links));
      throw new ConfirmFailureShown("REPLACE_FAILED");
    }
    setClientLinks((prev) =>
      prev
        ? {
            ...prev,
            on: { upload: !!made.uploadLink, review: !!made.reviewLink, connect: !!made.connectLink },
            connectStopped: false,
          }
        : prev,
    );
    toast.success(clientLinksReplacedMessage(made));
  }, [toast, workspaceId]);

  // R7-pages L3: on a plan without client links, turns them all off instead.
  const turnOffClientLinks = useCallback(async () => {
    try {
      await requestClientLinksTurnOff(fetch, workspaceId);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : CLIENT_LINKS_MAYBE_OFF_MESSAGE);
      void fetchClientLinks(workspaceId).then((links) => links && setClientLinks(links));
      throw new ConfirmFailureShown("TURN_OFF_FAILED");
    }
    setClientLinks((prev) =>
      prev ? { ...prev, on: { upload: false, review: false, connect: false }, connectStopped: false } : prev,
    );
    toast.success(clientLinksTurnedOffMessage(clientLinks));
  }, [clientLinks, toast, workspaceId]);

  // ConfirmDialog contract: throw to keep the dialog open on failure. Verbatim
  // MemberView.handleLeave — an owner may leave once another owner remains (the
  // Leave control is disabled below until then; the server backstops with a
  // 400 either way).
  const handleLeave = useCallback(async () => {
    const response = await fetchOrNoAnswer("/api/workspaces/leave", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ workspaceId }),
    });
    if (!response.ok) {
      const data = (await response.json().catch(() => null)) as { error?: string } | null;
      toast.error(answerFailureText(response.status, data, LEAVE_MAYBE_LEFT_MESSAGE, "Couldn't leave the workspace."));
      throw new ConfirmFailureShown("LEAVE_FAILED");
    }
    toast.success("Left the workspace.");
    // The route moved the active workspace; R15: a full load of this page, so the
    // top bar and the banner (read once per page load) follow it.
    dropLeaveGuards();
    afterWorkspaceChange();
  }, [toast, workspaceId]);

  // Derived from the loaded roster each render, so it stays fresh after every
  // local-state role change above. Gates the last-owner demote/leave guards.
  const ownerCount = members?.filter((m) => m.role === "owner").length ?? 0;
  const leaveBlocked = leaveBlockedText(members, onlyWorkspace);

  return (
    <Card className="flex flex-col gap-8 p-6">
      {/* Rename */}
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="workspace-name">Workspace name</Label>
        <div className="flex flex-col gap-2 sm:flex-row">
          <Input
            ref={nameFieldRef}
            id="workspace-name"
            value={name}
            onChange={(event) => setName(event.target.value)}
            className="sm:max-w-sm"
            aria-describedby="workspace-name-count"
          />
          <Button
            ref={saveNameRef}
            size="sm"
            variant="outline"
            className="shrink-0 sm:w-auto"
            loading={savingName}
            disabled={!workspaceNameSavable(name, savedName)}
            onClick={handleSaveName}
          >
            {savingName ? "Saving…" : "Save"}
          </Button>
        </div>
        <CharacterCount
          id="workspace-name-count"
          label="Workspace name"
          text={name}
          count={(typed) => workspaceNameToSave(typed).length}
          max={WORKSPACE_NAME_MAX_LENGTH}
          action="save"
        />
      </div>

      {/* Invite link */}
      <div className="flex flex-col gap-2 border-t border-border pt-6">
        <h3 className="text-sm font-medium text-foreground">Invite link</h3>
        <p className="text-sm text-muted-foreground">
          Share this link so teammates can join this workspace.
        </p>

        {/* R59 second look L1: one holder keeps the loading line and whichever state shows,
            so after Try again the focus watch (focusThroughRetry) finds what took the Alert's place. */}
        <div className="flex flex-col gap-2">
          <AnnouncedText className="sr-only" text={inviteLoading ? "Loading invite link…" : ""} />
          {inviteLoading ? (
            <Skeleton className="mt-1 h-9 w-full max-w-sm" />
          ) : invite ? (
            <div className="mt-2 flex flex-col gap-2">
              {freshUrl ? (
                <div className="flex flex-col gap-2 sm:flex-row">
                  <Input readOnly value={freshUrl} aria-label="New invite link" className="font-mono text-base sm:text-xs sm:max-w-md" />
                  <Button ref={copyInviteRef} size="sm" variant="outline" className="shrink-0" onClick={copyInviteUrl}>
                    <Copy aria-hidden className="h-4 w-4" />
                    Copy link
                  </Button>
                </div>
              ) : (
                <p className="text-sm text-muted-foreground">
                  Link created {formatDate(invite.createdAt)} — for security it can&apos;t be shown
                  again. If you&apos;ve lost it, create a new one. That turns this one off.
                </p>
              )}
              <p className="text-xs text-muted-foreground">
                Expires {formatDate(invite.expiresAt)}
              </p>
              <div className="flex flex-wrap gap-2">
                <Button size="sm" variant="outline" loading={inviteBusy} onClick={createInvite}>
                  Create new invite link
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                  onClick={() => setRevokeOpen(true)}
                >
                  Revoke
                </Button>
              </div>
            </div>
          ) : inviteReadFailure ? (
            <>
              <Alert variant="danger" className="mt-2">
                {/* A workspace refusal and a changed role make LoadError's step Reload page. */}
                {inviteReadFailure.retry || loadErrorAsksReload(inviteReadFailure.text) ? (
                  <LoadError
                    message={inviteReadFailure.text}
                    retryLabel="Try again"
                    onRetry={() => {
                      setInviteLoading(true);
                      setInviteAttempt((attempt) => attempt + 1);
                    }}
                  />
                ) : (
                  <p>{inviteReadFailure.text}</p>
                )}
              </Alert>
              <div>
                <Button size="sm" variant="outline" loading={inviteBusy} onClick={createInvite}>
                  Create new invite link
                </Button>
              </div>
            </>
          ) : (
            <div>
              <Button size="sm" variant="outline" loading={inviteBusy} onClick={createInvite}>
                Create invite link
              </Button>
            </div>
          )}
        </div>
      </div>

      {/* Members */}
      <div className="flex flex-col gap-2 border-t border-border pt-6">
        <h3 className="text-sm font-medium text-foreground">Members</h3>
        <AnnouncedText className="sr-only" text={membersLoading ? "Loading members…" : ""} />
        {membersLoading ? (
          <>
            <div className="flex flex-col gap-2" aria-hidden>
              <Skeleton className="h-10 w-full" />
              <Skeleton className="h-10 w-full" />
            </div>
          </>
        ) : membersError ? (
          // R41 pages L3: announced, as every load error.
          <Alert variant="danger">
            <LoadError
              message={membersError}
              onRetry={() => {
                setMembersError(null);
                setMembersLoading(true);
                setMembersAttempt((attempt) => attempt + 1);
              }}
            />
          </Alert>
        ) : members && members.length > 0 ? (
          <ul className="divide-y divide-border">
            {members.map((member) => (
              <li key={member.userId} className="flex flex-col gap-2 py-3 sm:flex-row sm:items-center sm:justify-between sm:gap-3">
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium text-foreground">
                    {teamMemberLines(member).label}
                  </p>
                  {teamMemberLines(member).email ? (
                    <p className="truncate text-xs text-muted-foreground">{member.email}</p>
                  ) : null}
                </div>
                <div className="flex flex-wrap items-center gap-2 sm:shrink-0">
                  <Badge variant={member.role === "owner" ? "default" : "secondary"}>
                    {member.role === "owner" ? "Owner" : "Member"}
                  </Badge>
                  {/* Owners are demoted, not removed: removing a co-owner is
                      the demote-then-remove flow the DELETE route guards for (it
                      refuses owner-role targets), so an owner row shows "Make
                      member" instead of "Remove". Disabled for the last
                      remaining owner — the server enforces the same >=1-owner
                      invariant with a 400. */}
                  {member.role === "owner" ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                      disabled={ownerCount < 2}
                      title={makeMemberBlockedTitle(members, onlyWorkspace)}
                      aria-label={`Make member ${personLabel(member, true)}`}
                      onClick={() => setDemoteTarget(member)}
                    >
                      Make member
                    </Button>
                  ) : (
                    <>
                      <Button
                        size="sm"
                        variant="ghost"
                        aria-label={`Make owner ${personLabel(member, true)}`}
                        onClick={() => setPromoteTarget(member)}
                      >
                        Make owner
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                        aria-label={`Remove ${personLabel(member, true)}`}
                        onClick={() => setRemoveTarget(member)}
                      >
                        Remove
                      </Button>
                    </>
                  )}
                </div>
              </li>
            ))}
          </ul>
        ) : null}
      </div>

      {/* R5-security L1 / R6 M2: a former owner's copies of the client links keep working until these are replaced. */}
      <ClientLinksPanel state={clientLinks} onReplace={replaceClientLinks} onTurnOff={turnOffClientLinks} />

      {/* Leave — an owner may step down once another owner exists. Disabled
          with an explanation once the loaded list shows one owner; while it
          loads or after a failed read, the server decides (it refuses the
          last owner with a 400). */}
      <div className="border-t border-border pt-6">
        <Button
          size="sm"
          variant="ghost"
          className="text-destructive hover:bg-destructive/10 hover:text-destructive"
          disabled={leaveBlocked !== null}
          onClick={() => setLeaveOpen(true)}
        >
          Leave workspace
        </Button>
        {leaveBlocked ? <p className="mt-2 text-sm text-muted-foreground">{leaveBlocked}</p> : null}
      </div>

      {deletion ? <DeleteWorkspace workspaceId={workspaceId} workspaceName={savedName} deletion={deletion} /> : null}

      <ConfirmDialog
        open={revokeOpen}
        onOpenChange={setRevokeOpen}
        destructive
        title="Revoke this invite link?"
        description="Anyone with the old link will no longer be able to join. You can create a new one anytime."
        confirmText="Revoke"
        onConfirm={revokeInvite}
        unreachableText={INVITE_MAYBE_REVOKED_MESSAGE}
      />

      <ConfirmDialog
        open={removeTarget !== null}
        onOpenChange={(open) => {
          if (!open) setRemoveTarget(null);
        }}
        destructive
        title={`Remove ${removeTarget ? personLabel(removeTarget, true) : "this member"}?`}
        description={REMOVE_MEMBER_DESCRIPTION}
        confirmText="Remove"
        onConfirm={confirmRemove}
        unreachableText={MEMBER_MAYBE_REMOVED_MESSAGE}
      />

      <ConfirmDialog
        open={promoteTarget !== null}
        onOpenChange={(open) => {
          if (!open) setPromoteTarget(null);
        }}
        title={`Make ${promoteTarget ? personLabel(promoteTarget, true) : "this member"} an owner?`}
        description="They'll be able to manage members, connections, and settings."
        confirmText="Make owner"
        onConfirm={confirmPromote}
        unreachableText={ROLE_MAYBE_CHANGED_MESSAGE}
      />

      <ConfirmDialog
        open={demoteTarget !== null}
        onOpenChange={(open) => {
          if (!open) setDemoteTarget(null);
        }}
        destructive
        title={`Make ${demoteTarget ? personLabel(demoteTarget, true) : "this member"} a member?`}
        description="They'll no longer manage members, connections, or settings."
        confirmText="Make member"
        onConfirm={confirmDemote}
        unreachableText={ROLE_MAYBE_CHANGED_MESSAGE}
      />

      <ConfirmDialog
        open={leaveOpen}
        onOpenChange={setLeaveOpen}
        destructive
        title="Leave this workspace?"
        description="You'll lose access to its accounts and posts. Your own account keeps working."
        confirmText="Leave"
        onConfirm={handleLeave}
        unreachableText={LEAVE_MAYBE_LEFT_MESSAGE}
      />
    </Card>
  );
}

/**
 * R118-P: a removal touches none of the person's posts, and publishing does not
 * ask who wrote one, so what they scheduled still goes out.
 */
export const REMOVE_MEMBER_DESCRIPTION =
  "They'll lose access to this workspace's accounts and posts. Posts they scheduled still go out as planned; to stop one, cancel it in Queue. Their own account keeps working.";

/**
 * R23 new-customer L2: runs of spaces collapse, as creating a workspace does,
 * so the name the delete dialog shows (HTML collapses them) is the one stored.
 */
/** The rename route's NAME_MAX_LENGTH (team-section.nameField.live.test.ts ties them). */
export const WORKSPACE_NAME_MAX_LENGTH = 60;
/** The rename route's own sentence for a longer name, shown without sending it. */
export const WORKSPACE_NAME_TOO_LONG_TEXT = `Name must be 1-${WORKSPACE_NAME_MAX_LENGTH} characters.`;

export function workspaceNameToSave(name: string): string {
  return name.replace(/\s+/g, " ").trim();
}

/**
 * R24 new-customer L1: Save is enabled on exactly the rule its handler saves
 * by, so it is never enabled for a press that does nothing ("Surf  Co" when
 * "Surf Co" is stored).
 */
export function workspaceNameSavable(typed: string, saved: string): boolean {
  const next = workspaceNameToSave(typed);
  // The stored side collapses too: a name saved before renames collapsed spaces
  // ("Surf  Co") would otherwise open with Save lit for no change.
  return next !== "" && next !== workspaceNameToSave(saved);
}

/** The typed name against the stored one, by the rule DELETE /api/workspaces/active uses. */
export function deleteConfirmMatches(typed: string, workspaceName: string): boolean {
  return workspaceNameMatches(typed, workspaceName);
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

/**
 * Owner-only "Delete this workspace". The confirm button is replaced by the
 * server's refusal sentence when one applies; otherwise the owner must type
 * the workspace name exactly, as DELETE /api/workspaces/active requires.
 * R7-pages L6: its error is announced (FormError, role="alert").
 */
export function DeleteWorkspace({
  workspaceId,
  workspaceName,
  deletion,
}: {
  workspaceId: string;
  workspaceName: string;
  deletion: WorkspaceDeletionInfo;
}) {
  const [confirmName, setConfirmName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useClearedOnClose(() => {
    setConfirmName("");
    setError(null);
  });
  const refusal = deletion.refusal ?? undoLockedAnswer(deletion.undoLock);

  async function handleDelete() {
    setBusy(true);
    setError(null);
    // Read at the press: offline now means the request never left.
    const onLineAtPress = navigator.onLine !== false;
    try {
      const response = await fetchOrNoAnswer("/api/workspaces/active", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ confirmName, workspaceId }),
      });
      if (!response.ok) {
        const data = (await response.json().catch(() => null)) as { error?: string } | null;
        setError(
          answerFailureText(response.status, data, WORKSPACE_MAYBE_DELETED_MESSAGE, "Could not delete this workspace. Reload the page and try again."),
        );
        setBusy(false);
        return;
      }
      // The route cleared the active-workspace cookie. R14-client-journey L1: a
      // full load, so the server and the account menu (which reads its
      // workspaces once per page load) re-resolve it; a client navigation left
      // the menu naming the deleted workspace. `busy` stays set while the page
      // unloads. R72 RA-4: what Create kept in this browser for it goes too.
      removeCreateDrafts(browserDraftStorage(), { workspaceId });
      // R106-A: and what Add many kept for it.
      removeBulkDrafts(browserDraftStorage(), { workspaceId });
      dropLeaveGuards();
      afterWorkspaceChange("/");
    } catch (error) {
      setError(confirmFailureText(error, WORKSPACE_MAYBE_DELETED_MESSAGE, onLineAtPress));
      setBusy(false);
    }
  }

  return (
    <div className="border-t border-border pt-6">
      <Button size="sm" variant="destructive" onClick={() => setOpen(true)}>
        Delete this workspace
      </Button>

      <Dialog open={open} onOpenChange={busy ? () => undefined : setOpen}>
        <DialogHeader>
          <DialogTitle>Delete {workspaceName}?</DialogTitle>
          <DialogDescription>This cannot be undone.</DialogDescription>
        </DialogHeader>
        <DialogBody className="flex flex-col gap-4">
          <p>
            {/* memberCount includes the owner, so 1 means nobody else is affected. */}
            {deletion.memberCount > 1
              ? `This removes the workspace for all ${deletion.memberCount} members, with its connections, media, posts and stats.`
              : "This removes the workspace with its connections, media, posts and stats."}{" "}
            {deletion.scheduledCount === 0
              ? "It has no scheduled posts."
              : `${plural(deletion.scheduledCount, "scheduled post", "scheduled posts")} will not go out.`}
          </p>
          <p>
            Connected platform accounts keep any access they granted until it is removed on each
            platform.
          </p>
          {deletion.paidPlan ? <p>{PAID_PLAN_WORKSPACE_DELETE_SENTENCE}</p> : null}
          {refusal ? (
            <Alert variant="danger">{refusal}</Alert>
          ) : (
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="delete-workspace-confirm">
                Type <strong>{workspaceName}</strong> to confirm
              </Label>
              <Input
                id="delete-workspace-confirm"
                autoComplete="off"
                autoCapitalize="off"
                autoCorrect="off"
                spellCheck={false}
                value={confirmName}
                onChange={(event) => setConfirmName(event.target.value)}
              />
            </div>
          )}
          {error ? <FormError message={error} /> : null}
        </DialogBody>
        <DialogFooter>
          <Button variant="outline" onClick={() => setOpen(false)} disabled={busy}>
            Cancel
          </Button>
          {refusal ? null : (
            <Button
              variant="destructive"
              loading={busy}
              disabled={!deleteConfirmMatches(confirmName, workspaceName)}
              onClick={handleDelete}
            >
              Delete workspace
            </Button>
          )}
        </DialogFooter>
      </Dialog>
    </div>
  );
}
