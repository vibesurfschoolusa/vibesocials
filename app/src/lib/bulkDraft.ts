import type { Platform } from "@prisma/client";

import type { BulkCaptionStatus, BulkFinishMode, BulkUploadStatus } from "@/lib/bulkPosts";
import type { DraftStorage } from "@/lib/createDraft";
import type { UploadedBlob } from "@/lib/createPostRequest";
import { GOOGLE_BUTTON_TYPES } from "@/lib/googlePostOptions";
import { PLATFORM_ORDER } from "@/lib/platforms";
import type { PlacementChoice } from "@/lib/storyPlacement";
import type { CoverChoice } from "@/lib/videoCover";
import { isYouTubePrivacy, type YouTubePrivacy } from "@/lib/youtubePrivacy";
import type { GoogleBusinessPostMetadata } from "@/server/platforms/types";

/**
 * R105-A: Add many's rows lived only in memory, so a tab iOS reloaded in the
 * background came back empty and every file had to be uploaded again. The
 * unsent batch is kept in this browser, as Create keeps its draft
 * (lib/createDraft.ts): per workspace and per person, offered back with
 * Restore or Discard, and gone once sent or discarded.
 *
 * Only rows whose upload finished are kept: a file can't be stored, only its
 * stored address. A created row is never kept, and a row being sent is kept as
 * one whose answer was unclear, so a reload mid-send can't send a post twice.
 *
 * A stored address that nothing registered is deleted by the orphan sweep
 * after its window (server/jobs/orphanBlobSweep.ts), so a row is kept for
 * that window less a margin, counted from its own upload: a restored row
 * never points at a deleted file. The page gets the window from the server.
 */

/** Room for a browser clock behind the store's, and a sweep that runs early in its day. */
export const BULK_DRAFT_SAFE_MARGIN_MS = 24 * 60 * 60 * 1000;

/** How long a kept upload may wait, from the sweep's own window. */
export function bulkDraftMaxAgeMs(sweepWindowMs: number): number {
  return sweepWindowMs - BULK_DRAFT_SAFE_MARGIN_MS;
}

/** What the page's row holds that the kept batch reads. */
export interface BulkDraftRowInput {
  /** The row's own id, kept: it is the post's key (clientKey), so the server creates the post once. */
  id: string;
  fileName: string;
  mimeType: string;
  upload: BulkUploadStatus;
  blob: UploadedBlob | null;
  /** When the upload finished (or the Media item was added), by this browser's clock. */
  uploadedAt?: number;
  mediaItemId: string | null;
  caption: string;
  captionStatus: BulkCaptionStatus;
  captionError: string | null;
  /** Write again: the caption on its way replaces the one in the box. */
  captionOverwrite?: boolean;
  altText: string;
  altTextAsked: boolean;
  altTextWriting: boolean;
  durationSec: number | null | undefined;
  videoWidth?: number | null;
  cover: CoverChoice;
  /**
   * R107-A fix round 1: a restored row's note that its file cover isn't back.
   * Its cover is then the default, so the note is what keeps the fact on the
   * next save; choosing a cover on the row clears it.
   */
  coverNote?: string | null;
  when: string;
  whenSetByHand: boolean;
  postId: string | null;
  uncertain: boolean;
  uncertainMode: BulkFinishMode | null;
  sending: boolean;
}

export type BulkDraftCover = Extract<CoverChoice, { kind: "default" | "frame" }>;

export interface BulkDraftRow {
  id: string;
  fileName: string;
  mimeType: string;
  blob: UploadedBlob;
  uploadedAt: number;
  mediaItemId: string | null;
  caption: string;
  captionStatus: "waiting" | "done" | "failed";
  captionError: string | null;
  /** A Write again was running when the page went: the earlier caption is kept, and the row says so. */
  writeAgainLost: boolean;
  /**
   * R106-A: its cover was chosen from a file, which can't be kept (the row
   * comes back with the default). R107-A: said on that row when it comes back.
   */
  coverFromFile: boolean;
  altText: string;
  altTextAsked: boolean;
  durationSec: number | null | undefined;
  videoWidth: number | null;
  cover: BulkDraftCover;
  when: string;
  whenSetByHand: boolean;
  uncertain: boolean;
  uncertainMode: BulkFinishMode | null;
}

/** The batch's own choices. `firstDay` is "" unless the person chose one. */
export interface BulkDraftBatch {
  deselected: Platform[];
  youtubePrivacy: YouTubePrivacy;
  googleMetadata: GoogleBusinessPostMetadata;
  instagramPlacement: PlacementChoice;
  facebookPlacement: PlacementChoice;
  timeOfDay: string;
  everyDays: number;
  firstDay: string;
  useSlots: boolean;
}

/**
 * R107-A: no counts. Four review rounds each found a count of left-out rows or
 * covers carried wrongly across trims, saves, markers and the previous
 * format, so the batch keeps two sticky facts instead, each set once and
 * cleared only with the batch.
 */
export interface BulkDraftFacts {
  /** Some post of this batch couldn't be kept: an upload unfinished, or a file too old. */
  someNotKept: boolean;
  /** A batch of the release before per-row covers said some covers came from a file. */
  legacyCoversLost: boolean;
}

export interface BulkDraft extends BulkDraftFacts {
  savedAt: number;
  rows: BulkDraftRow[];
  batch: BulkDraftBatch;
}

const isString = (value: unknown): value is string => typeof value === "string";
const isNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const isObject = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object";

const KEY_PREFIX = "vs:bulk-draft:";

/** Per workspace and per signed-in user, so another account on this browser never sees it. */
export function bulkDraftKey(workspaceId: string, userId: string): string {
  return `${KEY_PREFIX}v1:${workspaceId}:${userId}`;
}

function keptRow(
  row: BulkDraftRowInput,
  now: number,
  maxAgeMs: number,
  sendingMode: BulkFinishMode | null,
): BulkDraftRow | "unfinished" | "too-old" {
  if (row.upload !== "done" || !row.blob || typeof row.uploadedAt !== "number") return "unfinished";
  if (now - row.uploadedAt > maxAgeMs) return "too-old";
  const captionPending = row.captionStatus === "waiting" || row.captionStatus === "writing";
  // Write again on its way: the box holds the earlier caption, which stays.
  const writeAgainLost = captionPending && row.captionOverwrite === true;
  return {
    id: row.id,
    fileName: row.fileName,
    mimeType: row.mimeType,
    blob: { url: row.blob.url, filename: row.blob.filename, mimeType: row.blob.mimeType, sizeBytes: row.blob.sizeBytes },
    uploadedAt: row.uploadedAt,
    mediaItemId: row.mediaItemId,
    caption: row.caption,
    // A first caption still being written is written again after Restore.
    captionStatus: writeAgainLost ? "done" : row.captionStatus === "done" || row.captionStatus === "failed" ? row.captionStatus : "waiting",
    captionError: row.captionStatus === "failed" ? row.captionError : null,
    writeAgainLost,
    altText: row.altText,
    altTextAsked: row.altTextAsked && !row.altTextWriting,
    durationSec: row.durationSec,
    videoWidth: row.videoWidth ?? null,
    // A cover chosen from a file is uploaded only when its post is sent, so it
    // has no stored address yet: the row goes back to the default and says so.
    cover: row.cover.kind === "frame" ? { kind: "frame", timeMs: row.cover.timeMs } : { kind: "default" },
    coverFromFile: row.cover.kind === "upload" || Boolean(row.coverNote),
    when: row.when,
    whenSetByHand: row.whenSetByHand,
    // Its post may exist already: never sent again on its own.
    uncertain: row.uncertain || row.sending,
    uncertainMode: row.uncertain ? row.uncertainMode : row.sending ? sendingMode : null,
  };
}

/**
 * The batch to keep, or null when no unsent row finished uploading. `maxAgeMs`
 * leaves out a row the sweep may delete before it is sent; `sendingMode` is
 * the press under way, which a row being sent keeps as its unclear send's;
 * `sticky` carries the facts of the batch this page restored.
 */
export function bulkDraftToKeep(
  rows: readonly BulkDraftRowInput[],
  batch: BulkDraftBatch,
  now: number,
  {
    maxAgeMs = Number.POSITIVE_INFINITY,
    sendingMode = null,
    sticky,
  }: { maxAgeMs?: number; sendingMode?: BulkFinishMode | null; sticky?: Partial<BulkDraftFacts> } = {},
): BulkDraft | null {
  const kept: BulkDraftRow[] = [];
  let someNotKept = sticky?.someNotKept === true;
  for (const row of rows) {
    if (row.postId !== null) continue;
    const one = keptRow(row, now, maxAgeMs, sendingMode);
    if (typeof one === "string") someNotKept = true;
    else kept.push(one);
  }
  if (kept.length === 0) return null;
  return {
    savedAt: now,
    rows: kept,
    someNotKept,
    legacyCoversLost: sticky?.legacyCoversLost === true,
    batch: { ...batch, deselected: [...batch.deselected] },
  };
}

/**
 * True when written. Fix round 2 (L2): a failed write (full storage) removes
 * the key, which works when storage is full, so an older copy holding rows
 * sent since is never offered.
 */
export function saveBulkDraft(storage: DraftStorage | null, key: string, draft: BulkDraft): boolean {
  if (!storage) return false;
  try {
    storage.setItem(key, JSON.stringify(draft));
    return true;
  } catch {
    clearBulkDraft(storage, key);
    return false;
  }
}

/**
 * R105-A fix round 3, as Create's clearCreateDraftIfSavedAt: removes the kept
 * batch only while it is still the one this page last wrote (or restored), so
 * a page whose rows are all sent never takes a batch another tab kept since.
 */
export function clearBulkDraftIfSavedAt(storage: DraftStorage | null, key: string, savedAt: number | null): boolean {
  if (savedAt === null) return false;
  try {
    const raw = storage?.getItem(key) ?? null;
    if (raw === null) return false;
    const kept = JSON.parse(raw) as { savedAt?: unknown } | null;
    if (kept?.savedAt !== savedAt) return false;
  } catch {
    return false;
  }
  clearBulkDraft(storage, key);
  return true;
}

/**
 * R105-A fix round 3, as Create's clearCreateDraftIfSent: a row the server
 * created (or answered already created) leaves the kept batch whichever tab
 * wrote it, so a sent row is never offered as unsent. True when it was there.
 */
export function removeSentFromBulkDraft(storage: DraftStorage | null, key: string, rowId: string): boolean {
  let draft: BulkDraft | null;
  try {
    const raw = storage?.getItem(key) ?? null;
    draft = raw === null ? null : parseDraft(JSON.parse(raw));
  } catch {
    return false;
  }
  if (!draft || !draft.rows.some((row) => row.id === rowId)) return false;
  const rows = draft.rows.filter((row) => row.id !== rowId);
  if (rows.length === 0) clearBulkDraft(storage, key);
  else saveBulkDraft(storage, key, { ...draft, rows });
  return true;
}

/** Said after the stored post's state when the server answered that it already exists. */
export const BULK_ALREADY_CREATED_NOTE = "Already created, from another tab or an earlier try.";

/** Under a restored row whose Write again hadn't answered. */
export const BULK_WRITE_AGAIN_LOST_TEXT =
  "The new caption wasn't finished when the page closed, so this is the earlier one. Press Write again for a new one.";

export function clearBulkDraft(storage: DraftStorage | null, key: string): void {
  try {
    storage?.removeItem(key);
  } catch {
    // Nothing more can be done; a stale batch expires on its own.
  }
}

/**
 * The kept batch, with each row judged by its own upload time (R106-A): a row
 * past `maxAgeMs` is left out, the batch notes that some posts couldn't be
 * kept, and it is kept again without it. A batch with no row left, or a
 * marker a sweep left for it, is removed: `expired` tells the page to say so once.
 */
export function openBulkDraft(
  storage: DraftStorage | null,
  key: string,
  now: number,
  maxAgeMs: number,
): OpenedBulkDraft {
  const opened = inspectBulkDraft(storage, key, now, maxAgeMs);
  if (opened.kind === "none") return { draft: null, expired: false };
  if (opened.kind === "draft") return { draft: opened.draft, expired: false };
  clearBulkDraft(storage, key);
  return { draft: null, expired: opened.kind === "expired" };
}

export interface OpenedBulkDraft {
  draft: BulkDraft | null;
  /** The batch was removed because every row was too old: said once by the page. */
  expired: boolean;
}

/**
 * R106-A fix round 2, R107-A: what a sweep from another page leaves in place
 * of a batch whose every row was too old: only that fact and when, no
 * captions, addresses, counts or other content, so that batch's own page can
 * still say so once.
 */
interface TooOldMarker {
  tooOld: true;
  at: number;
}

/** The previous release's markers also held counts, which are not read. */
function parseMarker(value: unknown): TooOldMarker | null {
  if (!isObject(value) || value.tooOld !== true || !isNumber(value.at)) return null;
  return { tooOld: true, at: value.at };
}

/**
 * What a key holds, judged row by row (trimmed rows are kept again). Writes
 * nothing for a batch with no row left or a marker: the caller decides
 * whether it is said now (its own page) or left as a marker (a sweep).
 */
function inspectBulkDraft(
  storage: DraftStorage | null,
  key: string,
  now: number,
  maxAgeMs: number,
): { kind: "none" } | { kind: "draft"; draft: BulkDraft } | { kind: "expired"; marker: boolean } | { kind: "stale" } {
  let raw: string | null;
  try {
    raw = storage?.getItem(key) ?? null;
  } catch {
    return { kind: "none" };
  }
  if (raw === null) return { kind: "none" };
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return { kind: "stale" };
  }
  const marker = parseMarker(value);
  if (marker) return now - marker.at > maxAgeMs ? { kind: "stale" } : { kind: "expired", marker: true };
  const draft = parseDraft(value);
  if (!draft) return { kind: "stale" };
  const rows = draft.rows.filter((row) => now - row.uploadedAt <= maxAgeMs);
  if (rows.length === 0) return { kind: "expired", marker: false };
  if (rows.length === draft.rows.length) return { kind: "draft", draft };
  const trimmed = { ...draft, rows, someNotKept: true };
  saveBulkDraft(storage, key, trimmed);
  return { kind: "draft", draft: trimmed };
}

/** The kept batch, or null (see openBulkDraft). */
export function readBulkDraft(storage: DraftStorage | null, key: string, now: number, maxAgeMs: number): BulkDraft | null {
  return openBulkDraft(storage, key, now, maxAgeMs).draft;
}

/**
 * Kept batches of other workspaces and accounts on this browser, past the
 * limit, go when Add many opens, as Create's drafts do.
 */
export function sweepBulkDrafts(storage: DraftStorage | null, now: number, maxAgeMs: number): void {
  const keys: string[] = [];
  try {
    if (!storage || typeof storage.key !== "function" || typeof storage.length !== "number") return;
    for (let index = 0; index < storage.length; index += 1) {
      const key = storage.key(index);
      if (key?.startsWith(KEY_PREFIX)) keys.push(key);
    }
  } catch {
    return;
  }
  for (const key of keys) {
    const found = inspectBulkDraft(storage, key, now, maxAgeMs);
    if (found.kind === "stale") clearBulkDraft(storage, key);
    // R106-A: an all-old batch of another page becomes a marker that page says once.
    else if (found.kind === "expired" && !found.marker) {
      const marker: TooOldMarker = { tooOld: true, at: now };
      try {
        storage?.setItem(key, JSON.stringify(marker));
      } catch {
        clearBulkDraft(storage, key);
      }
    }
  }
}

/**
 * R106-A L2, by Create's rules (removeCreateDrafts): after an account or a
 * workspace is deleted, what Add many kept for it in this browser (captions,
 * descriptions, file addresses) goes too. Keys are
 * `vs:bulk-draft:<version>:<workspace>:<user>`, every version.
 */
export function removeBulkDrafts(storage: DraftStorage | null, owner: { userId?: string; workspaceId?: string }): void {
  const keys: string[] = [];
  try {
    if (!storage || typeof storage.key !== "function" || typeof storage.length !== "number") return;
    for (let index = 0; index < storage.length; index += 1) {
      const key = storage.key(index);
      if (key?.startsWith(KEY_PREFIX)) keys.push(key);
    }
  } catch {
    return;
  }
  for (const key of keys) {
    const [, , , workspaceId, userId] = key.split(":");
    const ofUser = owner.userId !== undefined && userId === owner.userId;
    const ofWorkspace = owner.workspaceId !== undefined && workspaceId === owner.workspaceId;
    if (ofUser || ofWorkspace) clearBulkDraft(storage, key);
  }
}


function parseBlob(value: unknown): UploadedBlob | null {
  if (!isObject(value)) return null;
  const { url, filename, mimeType, sizeBytes } = value;
  if (!isString(url) || !url.startsWith("https://") || !isString(filename) || !isString(mimeType) || !isNumber(sizeBytes)) {
    return null;
  }
  return { url, filename, mimeType, sizeBytes };
}

function parseMode(value: unknown): BulkFinishMode | null {
  return value === "schedule" || value === "draft" ? value : null;
}

function parseRow(value: unknown): BulkDraftRow | null {
  if (!isObject(value)) return null;
  const blob = parseBlob(value.blob);
  const strings = [value.fileName, value.mimeType, value.caption, value.altText, value.when];
  if (!blob || !strings.every(isString) || !isNumber(value.uploadedAt)) return null;
  const captionStatus = value.captionStatus;
  if (captionStatus !== "waiting" && captionStatus !== "done" && captionStatus !== "failed") return null;
  const cover: BulkDraftCover =
    isObject(value.cover) && value.cover.kind === "frame" && isNumber(value.cover.timeMs)
      ? { kind: "frame", timeMs: value.cover.timeMs }
      : { kind: "default" };
  if (!isString(value.id) || value.id === "") return null;
  return {
    id: value.id,
    fileName: value.fileName as string,
    mimeType: value.mimeType as string,
    blob,
    uploadedAt: value.uploadedAt,
    mediaItemId: isString(value.mediaItemId) && value.mediaItemId !== "" ? value.mediaItemId : null,
    caption: value.caption as string,
    captionStatus,
    captionError: isString(value.captionError) ? value.captionError : null,
    writeAgainLost: value.writeAgainLost === true,
    coverFromFile: value.coverFromFile === true,
    altText: value.altText as string,
    altTextAsked: value.altTextAsked === true,
    durationSec: isNumber(value.durationSec) ? value.durationSec : value.durationSec === null ? null : undefined,
    videoWidth: isNumber(value.videoWidth) ? value.videoWidth : null,
    cover,
    when: value.when as string,
    whenSetByHand: value.whenSetByHand === true,
    uncertain: value.uncertain === true,
    uncertainMode: parseMode(value.uncertainMode),
  };
}

function parsePlacement(value: unknown): PlacementChoice {
  if (isObject(value) && (value.placement === "feed" || value.placement === "story" || value.placement === "both")) {
    return { placement: value.placement, returnedToFeed: value.returnedToFeed === true };
  }
  return { placement: "feed", returnedToFeed: false };
}

function parseGoogle(value: unknown): GoogleBusinessPostMetadata {
  if (!isObject(value) || !isObject(value.button)) return { postType: "update" };
  const type = value.button.type;
  if (!(GOOGLE_BUTTON_TYPES as readonly unknown[]).includes(type)) return { postType: "update" };
  const button = type === "CALL" ? { type } : { type, url: isString(value.button.url) ? value.button.url : "" };
  return { postType: "update", button: button as GoogleBusinessPostMetadata["button"] };
}

function parseBatch(value: unknown): BulkDraftBatch | null {
  if (!isObject(value)) return null;
  const deselected = Array.isArray(value.deselected)
    ? PLATFORM_ORDER.filter((platform) => (value.deselected as unknown[]).includes(platform))
    : [];
  return {
    deselected,
    youtubePrivacy: isYouTubePrivacy(value.youtubePrivacy) ? value.youtubePrivacy : "public",
    googleMetadata: parseGoogle(value.googleMetadata),
    instagramPlacement: parsePlacement(value.instagramPlacement),
    facebookPlacement: parsePlacement(value.facebookPlacement),
    timeOfDay: isString(value.timeOfDay) && /^\d{2}:\d{2}$/.test(value.timeOfDay) ? value.timeOfDay : "18:00",
    everyDays: Number.isInteger(value.everyDays) && (value.everyDays as number) >= 1 ? (value.everyDays as number) : 1,
    firstDay: isString(value.firstDay) && /^\d{4}-\d{2}-\d{2}$/.test(value.firstDay) ? value.firstDay : "",
    useSlots: value.useSlots === true,
  };
}

/** Whether a stored batch's rows say each one's cover came from a file (R106-A), or it predates that. */
function rowsCarryCoverFact(value: unknown): boolean {
  return isObject(value) && Array.isArray(value.rows) && value.rows.some((one) => isObject(one) && "coverFromFile" in one);
}

/**
 * Only the known fields, each of its own type; anything else is no batch.
 * R107-A: the previous releases' counts are read only to set the facts, and
 * never written again.
 */
function parseDraft(value: unknown): BulkDraft | null {
  if (!isObject(value) || !isNumber(value.savedAt) || !Array.isArray(value.rows)) return null;
  const rows = value.rows.map(parseRow);
  if (rows.length === 0 || rows.some((row) => row === null)) return null;
  const batch = parseBatch(value.batch);
  if (!batch) return null;
  const counted = (field: unknown) => Number.isInteger(field) && (field as number) > 0;
  return {
    savedAt: value.savedAt,
    rows: rows as BulkDraftRow[],
    someNotKept: value.someNotKept === true || counted(value.notKept) || counted(value.tooOld),
    legacyCoversLost: value.legacyCoversLost === true || (!rowsCarryCoverFact(value) && counted(value.coversLost)),
    batch,
  };
}

/** Said once a batch is offered or restored without some of its posts; no number, so none can be wrong. */
export const BULK_SOME_NOT_KEPT_TEXT =
  "Some posts from this batch couldn't be kept (too old, or not finished uploading). Add those again.";

/** A legacy batch's covers chosen from a file, which no row can name. */
export const BULK_LEGACY_COVERS_TEXT = "Some covers aren't back: choose them again on their posts.";

/** Said once when every row of the kept batch was too old to restore and it was removed. */
export const BULK_TOO_OLD_TEXT = "Posts you kept in Add many here were too old to restore. Add them again.";

/** On a restored row whose cover was chosen from a file. */
export const BULK_COVER_NOT_BACK_TEXT = "This post's cover was chosen from a file and isn't back. Choose it again.";

function factsText(facts: BulkDraftFacts): string {
  return (facts.someNotKept ? ` ${BULK_SOME_NOT_KEPT_TEXT}` : "") + (facts.legacyCoversLost ? ` ${BULK_LEGACY_COVERS_TEXT}` : "");
}

/** The offer's line: how many there are, when they were kept (the time today, else the date), and what couldn't be. */
export function bulkDraftOfferText(draft: BulkDraft, now: Date): string {
  const at = new Date(draft.savedAt);
  const today = at.toDateString() === now.toDateString();
  const when = today ? `at ${at.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}` : `on ${at.toLocaleDateString()}`;
  const one = draft.rows.length === 1;
  return `You have ${one ? "an unsent post" : "unsent posts"} from Add many, kept ${when}.${factsText(draft)} Restore ${one ? "it" : "them"} or discard ${one ? "it" : "them"}.`;
}

/** The line after Restore: `restored` rows came back. */
export function bulkDraftRestoredText(draft: BulkDraftFacts & { rows: readonly unknown[] }, restored = draft.rows.length): string {
  return `${restored === 1 ? "Your unsent post is back." : "Your unsent posts are back."}${factsText(draft)}`;
}
