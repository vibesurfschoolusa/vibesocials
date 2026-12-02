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

export type CreateDraft = {
  savedAt: number;
  caption: string;
  overrides: PlatformOverrides | null;
  platforms: Platform[];
  media: DraftMedia | null;
};

export type DraftStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

/** Per workspace and per signed-in user, so another account on this browser never sees it. */
export function createDraftKey(workspaceId: string, userId: string): string {
  return `vs:create-draft:v1:${workspaceId}:${userId}`;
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
  platforms: readonly Platform[];
  media: DraftMedia | null;
  sending: boolean;
  savedAt: number;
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
    platforms: [...state.platforms],
    media: cleanMedia(state.media),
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
  if (typeof draft.caption !== "string" || !Array.isArray(draft.platforms)) return null;
  return {
    savedAt: draft.savedAt,
    caption: draft.caption,
    overrides: cleanOverrides(draft.overrides),
    platforms: draft.platforms.filter(isPlatform),
    media: cleanMedia(draft.media),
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

/** After Restore, when the kept post had a picked file: it can only come back by choosing it again. */
export function draftFileAgainText(name: string): string {
  return `Your caption is back. Choose ${name} again to attach it.`;
}
