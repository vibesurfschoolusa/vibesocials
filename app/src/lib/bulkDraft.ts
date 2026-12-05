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
 * after its window (server/jobs/orphanBlobSweep.ts), so a batch is kept for
 * that window less a margin, counted from its oldest upload: a restored row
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
  /** The row's own id: kept, so a send from any tab is known by it (the sent record). */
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

export interface BulkDraft {
  savedAt: number;
  /** The tab that wrote it (bulkTabId): only that tab writes or clears it. */
  tabId: string | null;
  rows: BulkDraftRow[];
  /** Rows not yet uploaded (or failed) when it was kept: they must be added again. */
  notKept: number;
  /** Kept rows whose cover was chosen from a file: it must be chosen again. */
  coversLost: number;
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
): BulkDraftRow | null {
  if (row.upload !== "done" || !row.blob || typeof row.uploadedAt !== "number") return null;
  if (now - row.uploadedAt > maxAgeMs) return null;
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
    // has no stored address yet: the row goes back to the default, and
    // bulkDraftToKeep counts it so the person is told.
    cover: row.cover.kind === "frame" ? { kind: "frame", timeMs: row.cover.timeMs } : { kind: "default" },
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
 * the press under way, which a row being sent keeps as its unclear send's.
 */
export function bulkDraftToKeep(
  rows: readonly BulkDraftRowInput[],
  batch: BulkDraftBatch,
  now: number,
  {
    maxAgeMs = Number.POSITIVE_INFINITY,
    sendingMode = null,
    tabId = null,
  }: { maxAgeMs?: number; sendingMode?: BulkFinishMode | null; tabId?: string | null } = {},
): BulkDraft | null {
  const kept: BulkDraftRow[] = [];
  let notKept = 0;
  let coversLost = 0;
  for (const row of rows) {
    if (row.postId !== null) continue;
    const one = keptRow(row, now, maxAgeMs, sendingMode);
    if (!one) notKept += 1;
    else {
      kept.push(one);
      if (row.cover.kind === "upload") coversLost += 1;
    }
  }
  if (kept.length === 0) return null;
  return { savedAt: now, tabId, rows: kept, notKept, coversLost, batch: { ...batch, deselected: [...batch.deselected] } };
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

/** The tab id of the kept batch in storage, null when there is none (or none readable). */
function keptTabId(storage: DraftStorage | null, key: string): string | null | undefined {
  let raw: string | null;
  try {
    raw = storage?.getItem(key) ?? null;
  } catch {
    return undefined;
  }
  if (raw === null) return null;
  try {
    const parsed = parseDraft(JSON.parse(raw));
    return parsed ? parsed.tabId : null;
  } catch {
    return null;
  }
}

/**
 * Fix round 2 (M1): one writer. A tab writes the kept batch only when there is
 * none or it is its own, so two Add many tabs never take turns overwriting it
 * (Restore makes it this tab's by writing it with the force flag).
 */
export function saveBulkDraftAsTab(
  storage: DraftStorage | null,
  key: string,
  draft: BulkDraft,
  { claim = false }: { claim?: boolean } = {},
): "saved" | "other-tab" | "failed" {
  if (!claim) {
    const owner = keptTabId(storage, key);
    if (owner === undefined) return "failed";
    if (owner !== null && owner !== draft.tabId) return "other-tab";
  }
  return saveBulkDraft(storage, key, draft) ? "saved" : "failed";
}

/** Removes the kept batch only when it is this tab's; true when removed. */
export function clearBulkDraftAsTab(storage: DraftStorage | null, key: string, tabId: string): boolean {
  if (keptTabId(storage, key) !== tabId) return false;
  clearBulkDraft(storage, key);
  return true;
}

const TAB_ID_KEY = "vs:bulk-tab";

/**
 * This tab's id, kept in session storage, which a reload of the same tab (iOS
 * included) keeps and another tab doesn't share. Without it, one for this page.
 */
export function bulkTabId(session: Pick<Storage, "getItem" | "setItem"> | null): string {
  const made = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
  try {
    const known = session?.getItem(TAB_ID_KEY);
    if (known) return known;
    session?.setItem(TAB_ID_KEY, made);
  } catch {
    // This page's own id: a reload counts as another tab, whose Restore claims the batch.
  }
  return made;
}

/** The browser's session storage, or null where it can't be reached. */
export function browserSessionStorage(): Pick<Storage, "getItem" | "setItem"> | null {
  try {
    return typeof window === "undefined" ? null : window.sessionStorage;
  } catch {
    return null;
  }
}

const SENT_PREFIX = "vs:bulk-sent:";

/** The rows sent from this browser, per workspace and person. */
export function bulkSentKey(workspaceId: string, userId: string): string {
  return `${SENT_PREFIX}v1:${workspaceId}:${userId}`;
}

type SentRecord = Record<string, { at: number; tab: string }>;

function readSent(storage: DraftStorage | null, key: string, now: number, maxAgeMs: number): SentRecord | null {
  let raw: string | null;
  try {
    raw = storage?.getItem(key) ?? null;
  } catch {
    return null;
  }
  const record: SentRecord = {};
  if (raw === null) return record;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return record;
  }
  if (!isObject(value)) return record;
  for (const [rowId, entry] of Object.entries(value)) {
    if (isObject(entry) && isNumber(entry.at) && isString(entry.tab) && now - entry.at <= maxAgeMs) {
      record[rowId] = { at: entry.at, tab: entry.tab };
    }
  }
  return record;
}

function writeSent(storage: DraftStorage | null, key: string, record: SentRecord): void {
  try {
    if (Object.keys(record).length === 0) storage?.removeItem(key);
    else storage?.setItem(key, JSON.stringify(record));
  } catch {
    // No record: sending works as before.
  }
}

/**
 * Fix round 2 (M1): written before a row's request leaves. The row id is the
 * identity, which a restored row keeps (a file's address would also match a
 * Media item rightly posted again). Entries past the batch age limit go.
 */
export function markBulkSent(
  storage: DraftStorage | null,
  key: string,
  rowIds: readonly string[],
  tabId: string,
  now: number,
  maxAgeMs: number,
): void {
  const record = readSent(storage, key, now, maxAgeMs);
  if (!record) return;
  for (const rowId of rowIds) record[rowId] = { at: now, tab: tabId };
  writeSent(storage, key, record);
}

/** A send the server clearly refused created nothing: the row may be sent again from any tab. */
export function unmarkBulkSent(storage: DraftStorage | null, key: string, rowIds: readonly string[]): void {
  const record = readSent(storage, key, 0, Number.POSITIVE_INFINITY);
  if (!record) return;
  for (const rowId of rowIds) delete record[rowId];
  writeSent(storage, key, record);
}

/** Was this row sent (or is it being sent) from another tab? Never for this tab's own sends. */
export function bulkSentElsewhere(
  storage: DraftStorage | null,
  key: string,
  rowId: string,
  tabId: string,
  now: number,
  maxAgeMs: number,
): boolean {
  const entry = readSent(storage, key, now, maxAgeMs)?.[rowId];
  return entry !== undefined && entry.tab !== tabId;
}

/** The line for rows a press found already sent from another tab, and took off this list. */
export function bulkAlreadySentText(count: number): string {
  return count === 1
    ? "1 post was already sent from another tab, so it was taken off this list. Check the Queue to see it."
    : `${count} posts were already sent from another tab, so they were taken off this list. Check the Queue to see them.`;
}

/** Said once by a tab whose kept batch another tab now writes. */
export const BULK_OTHER_TAB_TEXT =
  "Another Add many tab is keeping its unsent posts, so the posts on this page won't come back if it reloads. Send them or save them as drafts before you leave.";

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

/** The kept batch, or null. One whose oldest upload is past `maxAgeMs` is removed. */
export function readBulkDraft(storage: DraftStorage | null, key: string, now: number, maxAgeMs: number): BulkDraft | null {
  let raw: string | null;
  try {
    raw = storage?.getItem(key) ?? null;
  } catch {
    return null;
  }
  if (raw === null) return null;
  let draft: BulkDraft | null;
  try {
    draft = parseDraft(JSON.parse(raw));
  } catch {
    draft = null;
  }
  if (!draft) {
    clearBulkDraft(storage, key);
    return null;
  }
  const oldest = Math.min(...draft.rows.map((row) => row.uploadedAt));
  if (now - oldest > maxAgeMs) {
    clearBulkDraft(storage, key);
    return null;
  }
  return draft;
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
  for (const key of keys) readBulkDraft(storage, key, now, maxAgeMs);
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

/** Only the known fields, each of its own type; anything else is no batch. */
function parseDraft(value: unknown): BulkDraft | null {
  if (!isObject(value) || !isNumber(value.savedAt) || !Array.isArray(value.rows)) return null;
  const rows = value.rows.map(parseRow);
  if (rows.length === 0 || rows.some((row) => row === null)) return null;
  const batch = parseBatch(value.batch);
  if (!batch) return null;
  const count = (field: unknown) => (Number.isInteger(field) && (field as number) > 0 ? (field as number) : 0);
  const tabId = isString(value.tabId) ? value.tabId : null;
  return { savedAt: value.savedAt, tabId, rows: rows as BulkDraftRow[], notKept: count(value.notKept), coversLost: count(value.coversLost), batch };
}

function filesToAddAgain(count: number): string {
  return `${count === 1 ? "1 file" : `${count} files`} hadn't finished uploading`;
}

/** The offer's line: how many, when they were kept (the time today, else the date), and what is lost. */
export function bulkDraftOfferText(draft: BulkDraft, now: Date): string {
  const at = new Date(draft.savedAt);
  const today = at.toDateString() === now.toDateString();
  const when = today ? `at ${at.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}` : `on ${at.toLocaleDateString()}`;
  const count = draft.rows.length;
  const posts = count === 1 ? "1 unsent post" : `${count} unsent posts`;
  const covers = draft.coversLost;
  const lost =
    (draft.notKept > 0 ? ` ${filesToAddAgain(draft.notKept)} and must be added again.` : "") +
    (covers > 0 ? ` ${coversFromFile(covers)} must be chosen again.` : "");
  return `You have ${posts} from Add many, kept ${when}.${lost} Restore ${count === 1 ? "it" : "them"} or discard ${count === 1 ? "it" : "them"}.`;
}

function coversFromFile(count: number): string {
  return `${count === 1 ? "1 cover" : `${count} covers`} chosen from a file`;
}

/** The line after Restore. */
export function bulkDraftRestoredText(restored: number, notKept: number, coversLost = 0): string {
  const back = restored === 1 ? "Your unsent post is back." : `Your ${restored} unsent posts are back.`;
  const files =
    notKept > 0
      ? ` ${filesToAddAgain(notKept)}, so ${notKept === 1 ? "it isn't: choose it" : "they aren't: choose them"} again.`
      : "";
  const covers =
    coversLost > 0
      ? ` ${coversFromFile(coversLost)} ${coversLost === 1 ? "isn't back: choose it again on its post" : "aren't back: choose them again on their posts"}.`
      : "";
  return `${back}${files}${covers}`;
}
