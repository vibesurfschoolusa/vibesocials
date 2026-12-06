import type { Platform } from "@prisma/client";

import { createHasUnsentWork } from "@/lib/leaveWarning";
import type { PlatformOverrides } from "@/lib/platformOverrides";
import { PLATFORM_ORDER } from "@/lib/platforms";
import { truncateGraphemes } from "@/lib/truncate";

/**
 * 2026-12-01: Back, a crash, or a tab closed after "Leave" used to lose what
 * was written on Create (Back can't be guarded in the app router). The unsent
 * post's text is kept in this browser and offered back instead.
 *
 * Only what the person typed and chose is kept. The short-video platform's
 * settings must be chosen each time by its rules, so they, and the other
 * per-post settings, are never kept. A picked file is kept by name only: it
 * can't be stored, and its upload address must not outlive the page.
 */

export const CREATE_DRAFT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export type DraftMedia = { kind: "library"; id: string } | { kind: "file"; name: string; type: string };

/**
 * R72 RA-1: the platforms the person unticked, not the ticked ones. On a
 * text-only page the platforms that need a file are greyed out, not unticked,
 * so a list of the ticked ones unticked them all on Restore. The first kept
 * drafts (`platforms`) read as no unticks known.
 */
export type CreateDraft = {
  savedAt: number;
  caption: string;
  overrides: PlatformOverrides | null;
  deselected: Platform[];
  media: DraftMedia | null;
  /**
   * R111-N: the post's key, sent with it (POST /api/posts clientKey). Kept with
   * the draft, so a draft restored after a reload during its send sends the
   * same key and the server answers with the post it made instead of making
   * a second one.
   */
  clientKey?: string;
};

/** The server's form for a post's key (server/jobs/postClientKey.ts). */
const CLIENT_KEY = /^[A-Za-z0-9_-]{1,64}$/;

/** A new post's key: one per draft, new after a successful send or a discard. */
export function newCreateClientKey(): string {
  return `c-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

function cleanClientKey(value: unknown): { clientKey?: string } {
  return typeof value === "string" && CLIENT_KEY.test(value) ? { clientKey: value } : {};
}

/** `length` and `key` only for the sweep, which lists every key. */
export type DraftStorage = Pick<Storage, "getItem" | "setItem" | "removeItem"> & Partial<Pick<Storage, "length" | "key">>;

const DRAFT_KEY_PREFIX = "vs:create-draft:";

/** Per workspace and per signed-in user, so another account on this browser never sees it. */
export function createDraftKey(workspaceId: string, userId: string): string {
  return `${DRAFT_KEY_PREFIX}v1:${workspaceId}:${userId}`;
}

/** The browser's storage, or null where it can't be reached (private window, blocked site data). */
export function browserDraftStorage(): DraftStorage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

/** The draft to keep for this form, or null when it holds no unsent work. */
export function draftToKeep(state: {
  caption: string;
  overrides: PlatformOverrides | null;
  deselected: readonly Platform[];
  media: DraftMedia | null;
  sending: boolean;
  savedAt: number;
  clientKey?: string;
}): CreateDraft | null {
  const unsent = createHasUnsentWork({
    hasFile: state.media !== null,
    caption: state.caption,
    overrides: state.overrides,
    sending: state.sending,
  });
  if (!unsent) return null;
  return {
    savedAt: state.savedAt,
    caption: state.caption,
    overrides: cleanOverrides(state.overrides),
    deselected: PLATFORM_ORDER.filter((platform) => state.deselected.includes(platform)),
    media: cleanMedia(state.media),
    ...cleanClientKey(state.clientKey),
  };
}

export function saveCreateDraft(storage: DraftStorage | null, key: string, draft: CreateDraft): void {
  try {
    storage?.setItem(key, JSON.stringify(draft));
  } catch {
    // Full or blocked storage: the post simply isn't kept.
  }
}

export function clearCreateDraft(storage: DraftStorage | null, key: string): void {
  try {
    storage?.removeItem(key);
  } catch {
    // Nothing more can be done; a stale draft expires on its own.
  }
}

/**
 * R72 RA-7: removes the kept draft only if it is still the one this tab last
 * wrote (or restored), so a send here never takes a draft another tab kept since.
 */
export function clearCreateDraftIfSavedAt(storage: DraftStorage | null, key: string, savedAt: number | null): boolean {
  if (savedAt === null) return false;
  try {
    const raw = storage?.getItem(key) ?? null;
    if (raw === null) return false;
    const kept = JSON.parse(raw) as { savedAt?: unknown } | null;
    if (kept?.savedAt !== savedAt) return false;
  } catch {
    return false;
  }
  clearCreateDraft(storage, key);
  return true;
}

/** What a send just sent, as a kept draft holds it. */
export type SentPost = { caption: string; media: DraftMedia | null };

function sameMedia(a: DraftMedia | null, b: DraftMedia | null): boolean {
  if (a === null || b === null) return a === b;
  if (a.kind === "library" && b.kind === "library") return a.id === b.id;
  if (a.kind === "file" && b.kind === "file") return a.name === b.name && a.type === b.type;
  return false;
}

/** Does the kept draft hold the post just sent: the same caption and the same media? */
export function draftMatchesSent(draft: Pick<CreateDraft, "caption" | "media">, sent: SentPost): boolean {
  return draft.caption === sent.caption && sameMedia(draft.media, sent.media);
}

/**
 * R73-C B5 (found live 2 Dec): after a successful send, the kept draft goes
 * when it holds the post just sent, whichever tab or time kept it, so a sent
 * post is never offered as unsent. A different kept draft stays.
 */
export function clearCreateDraftIfSent(storage: DraftStorage | null, key: string, sent: SentPost): boolean {
  let draft: CreateDraft | null;
  try {
    const raw = storage?.getItem(key) ?? null;
    draft = raw === null ? null : parseDraft(JSON.parse(raw));
  } catch {
    return false;
  }
  if (!draft || !draftMatchesSent(draft, sent)) return false;
  clearCreateDraft(storage, key);
  return true;
}

/** Every draft key in this storage, or none when it can't be listed. */
function draftKeys(storage: DraftStorage | null): string[] {
  const keys: string[] = [];
  try {
    if (!storage || typeof storage.key !== "function" || typeof storage.length !== "number") return keys;
    for (let index = 0; index < storage.length; index += 1) {
      const key = storage.key(index);
      if (key?.startsWith(DRAFT_KEY_PREFIX)) keys.push(key);
    }
  } catch {
    return [];
  }
  return keys;
}

/**
 * R72 RA-4: run when Create opens. A draft was otherwise removed only when its
 * own key was read again, so one kept in another workspace or by another
 * account stayed for good. Every version's key is swept.
 */
export function sweepCreateDrafts(storage: DraftStorage | null, now: number): void {
  for (const key of draftKeys(storage)) {
    let draft: CreateDraft | null = null;
    try {
      const raw = storage?.getItem(key) ?? null;
      draft = raw === null ? null : parseDraft(JSON.parse(raw));
    } catch {
      draft = null;
    }
    if (!draft || now - draft.savedAt > CREATE_DRAFT_MAX_AGE_MS) clearCreateDraft(storage, key);
  }
}

/**
 * R72 RA-4: after an account or a workspace is deleted, what this browser kept
 * for it goes too. Keys are `vs:create-draft:<version>:<workspace>:<user>`.
 */
export function removeCreateDrafts(storage: DraftStorage | null, owner: { userId?: string; workspaceId?: string }): void {
  for (const key of draftKeys(storage)) {
    const [, , , workspaceId, userId] = key.split(":");
    const ofUser = owner.userId !== undefined && userId === owner.userId;
    const ofWorkspace = owner.workspaceId !== undefined && workspaceId === owner.workspaceId;
    if (ofUser || ofWorkspace) clearCreateDraft(storage, key);
  }
}

/** The kept draft, or null. One older than 7 days is removed. */
export function readCreateDraft(storage: DraftStorage | null, key: string, now: number): CreateDraft | null {
  let raw: string | null = null;
  try {
    raw = storage?.getItem(key) ?? null;
  } catch {
    return null;
  }
  if (raw === null) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  const draft = parseDraft(value);
  if (!draft) return null;
  if (now - draft.savedAt > CREATE_DRAFT_MAX_AGE_MS) {
    clearCreateDraft(storage, key);
    return null;
  }
  return draft;
}

function isPlatform(value: unknown): value is Platform {
  return typeof value === "string" && (PLATFORM_ORDER as readonly string[]).includes(value);
}

function cleanOverrides(value: unknown): PlatformOverrides | null {
  if (!value || typeof value !== "object") return null;
  const kept: PlatformOverrides = {};
  for (const [platform, text] of Object.entries(value)) {
    if (isPlatform(platform) && typeof text === "string" && text.trim() !== "") kept[platform] = text;
  }
  return Object.keys(kept).length > 0 ? kept : null;
}

function cleanMedia(value: unknown): DraftMedia | null {
  if (!value || typeof value !== "object") return null;
  const media = value as Record<string, unknown>;
  if (media.kind === "library" && typeof media.id === "string" && media.id !== "") {
    return { kind: "library", id: media.id };
  }
  if (media.kind === "file" && typeof media.name === "string" && typeof media.type === "string") {
    return { kind: "file", name: media.name, type: media.type };
  }
  return null;
}

/** Only the known fields, each of its own type; anything else is no draft. */
function parseDraft(value: unknown): CreateDraft | null {
  if (!value || typeof value !== "object") return null;
  const draft = value as Record<string, unknown>;
  if (typeof draft.savedAt !== "number" || !Number.isFinite(draft.savedAt)) return null;
  if (typeof draft.caption !== "string") return null;
  let deselected: Platform[];
  if (Array.isArray(draft.deselected)) {
    const unticked: unknown[] = draft.deselected;
    deselected = PLATFORM_ORDER.filter((platform) => unticked.includes(platform));
  } else if (Array.isArray(draft.platforms)) {
    // A v1 draft: its ticked list can't tell an untick from a greyed platform.
    deselected = [];
  } else {
    return null;
  }
  return {
    savedAt: draft.savedAt,
    caption: draft.caption,
    overrides: cleanOverrides(draft.overrides),
    deselected,
    media: cleanMedia(draft.media),
    ...cleanClientKey(draft.clientKey),
  };
}

const OFFER_CAPTION_GRAPHEMES = 60;

/** The offer line's text: when it was kept (the time today, else the date) and how it starts. */
export function draftOfferText(draft: CreateDraft, now: Date): string {
  const at = new Date(draft.savedAt);
  const today = at.toDateString() === now.toDateString();
  const when = today ? at.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : at.toLocaleDateString();
  const caption = draft.caption.trim();
  if (caption === "") return `You have an unsent post from ${when} with no caption`;
  const cut = truncateGraphemes(caption, OFFER_CAPTION_GRAPHEMES);
  return `You have an unsent post from ${when}: "${cut === caption ? caption : `${cut}…`}"`;
}

/**
 * After Restore, when the kept post had a picked file: it can only come back by
 * choosing it again. R72 RA-3a: "Your caption is back" only when one was kept.
 */
export function draftFileAgainText(name: string, captionBack: boolean): string {
  return `${captionBack ? "Your caption is back. " : ""}Choose ${name} again to attach it.`;
}
