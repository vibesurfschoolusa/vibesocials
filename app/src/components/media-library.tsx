"use client";

import Image from "next/image";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import type { DragEvent, MouseEvent, Ref } from "react";
import { upload } from "@vercel/blob/client";
import {
  Copy,
  File as FileIcon,
  ImageOff,
  Images,
  UploadCloud,
  PlayCircle,
  Repeat,
  Trash2,
} from "lucide-react";

import { pickerItemName } from "@/app/posts/bulk/media-picker-dialog";
import { CaptionCounter } from "@/components/caption-counter";
import { ExternalLink } from "@/components/external-link";
import { Alert } from "@/components/ui/alert";
import { AnnouncedText, useAnnounce } from "@/components/ui/announcer";
import { Button } from "@/components/ui/button";
import { LoadError, LoadMoreButton } from "@/components/load-error";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { ClientLinkPlanNotice } from "@/components/client-link-plan-notice";
import { ConfirmDialog, ConfirmFailureShown, confirmFailureText } from "@/components/ui/dialog";
import { focusAfterPress } from "@/lib/focusAfter";
import { answerLostText } from "@/lib/answerLost";
import { fetchOrNoAnswer, isNoAnswer, isNoConnection } from "@/lib/requestNoAnswer";
import { EmptyState } from "@/components/ui/empty-state";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { useToast } from "@/components/ui/toast";
import { generateBlobKey, uploadSizePayload } from "@/lib/blobKey";
import { bulkHandoffHref, toggleMediaSelection } from "@/lib/bulkMedia";
import { BULK_MAX_FILES } from "@/lib/bulkPosts";
import { captionCounter, captionTooLongMessage } from "@/lib/captionLimits";
import { isHeicFile, prepareUploadFile, unknownTypeMessage, uploadTypeOf } from "@/lib/prepareUploadFile";
import { explainUploadFailure, UPLOAD_OFFLINE_MESSAGE, uploadRouteUrl } from "@/lib/uploadFailure";
import { countWord } from "@/lib/plural";
import { SIGNED_OUT_ERROR } from "@/lib/signedOutMessage";
import { pageWorkspaceRefusalText, WORKSPACE_CHANGED_SAVE_MESSAGE, withWorkspaceId } from "@/lib/workspaceChanged";
import {
  appendMediaPage,
  buildMediaCreateBody,
  daysUntilRemoval,
  prependMediaItem,
  removeMediaItem,
} from "@/lib/mediaDto";
import { readVideoForAutoFill } from "@/lib/extractVideoFrames";
import { RETENTION_DAYS } from "@/server/jobs/mediaRetention";

interface MediaItemDto {
  id: string;
  originalFilename: string;
  mimeType: string;
  sizeBytes: number;
  baseCaption: string;
  storageLocation: string;
  createdAt: string;
  lastUsedAt: string | null;
  /** Present only on a file sent through the client upload link (lib/mediaDto.ts). */
  clientSenderName?: string | null;
  clientNote?: string | null;
  /** R77-L: when the retention sweep counts from, or null when it will not remove the file (lib/mediaDto.ts). */
  removalCountsFrom?: string | null;
  /** Weekly auto-fill (lib/mediaDto.ts): videos only, from GET /api/media. */
  autoFillFrames?: "saved" | "missing" | "failed";
  leftOutOfAutoFill?: boolean;
}

interface ListResponse {
  items: MediaItemDto[];
  /** Opaque `?cursor=` token for the next (older) page; null on the last page. */
  nextCursor: string | null;
}

interface CreateResponse {
  mediaItem: MediaItemDto;
}

/** The card's retention note: "soon" at 0, else "in 1 day" / "in N days". */
/**
 * The library's own error sentences (R5-pages L8): what happened and what to
 * do next. A server answer with its own sentence is shown instead.
 */
export const MEDIA_MESSAGES = {
  loadNetwork: "Couldn't load your media. Check your connection, then press Retry.",
  loadFailed: "Couldn't load your media. Press Retry in a moment.",
  loadMoreNetwork: "Couldn't load more media. Check your connection, then press Load more again.",
  loadMoreFailed: "Couldn't load more media. Press Load more to try again.",
  noFile: "Choose a photo or video first. Then press Upload.",
  uploadNetwork: "Couldn't upload the file. Check your connection and try again.",
  uploadFailed: "Couldn't save the upload. Upload the file again.",
  // R28 NN2: the save and the delete may have gone through when the answer is lost.
  saveLost: answerLostText("the file may have been saved to your library", "Reload this page to see it before you upload it again."),
  deleteLost: answerLostText("the file may have been deleted", "Reload this page to see."),
  deleteFailed: "Couldn't delete the file. Try again in a moment.",
} as const;

/** A refused save: the route's sentence, else an unreadable 5xx may come after the save (lead review). */
export function mediaSaveFailureText(status: number, data: { error?: string } | null): string {
  if (typeof data?.error === "string" && data.error) return data.error;
  return status >= 500 ? MEDIA_MESSAGES.saveLost : MEDIA_MESSAGES.uploadFailed;
}

/** R31: a file deleted meanwhile (or another workspace's), never a bare "Not found". */
export const MEDIA_GONE_TEXT = "This file no longer exists.";

/**
 * A refused delete: the route's sentence. R42 pages-a L4: a 5xx is the
 * route's only when it carries its MEDIA_DELETE_FAILED code (it says to try
 * again); any other 5xx may come after the delete, so it says so.
 */
export function mediaDeleteFailureText(status: number, data: { error?: string; code?: string } | null): string {
  if (status === 404) return MEDIA_GONE_TEXT;
  const sentence = typeof data?.error === "string" && data.error ? data.error : null;
  if (status >= 500) return sentence && data?.code === "MEDIA_DELETE_FAILED" ? sentence : MEDIA_MESSAGES.deleteLost;
  return sentence ?? MEDIA_MESSAGES.deleteFailed;
}

/*
 * R28 NN2 (client-journey L1, pages L1): the route turns the old upload link
 * off before it answers, so a lost answer may leave a new link, or none.
 */
export const UPLOAD_LINK_MAYBE_MADE_MESSAGE = answerLostText(
  "a new upload link may have been made, which turns any old one off",
  "Reload this page and copy the link before you send it.",
);
export const UPLOAD_LINK_MAYBE_OFF_MESSAGE = answerLostText(
  "the upload link may have been turned off",
  "Reload this page to see.",
);

/**
 * An upload's failure as a sentence: a network failure (fetch throws a
 * TypeError: the browser says Failed to fetch) in plain words; our own explained errors
 * (lib/uploadFailure.ts, lib/prepareUploadFile.ts) as they are.
 */
export function uploadErrorMessage(error: unknown): string {
  // The file reached storage; only the answer to saving it to the library was lost.
  if (isNoAnswer(error)) return MEDIA_MESSAGES.saveLost;
  if (error instanceof TypeError || !(error instanceof Error) || !error.message) return MEDIA_MESSAGES.uploadNetwork;
  // R24: offline, the upload and the save read as this page's one sentence.
  if (error.message === UPLOAD_OFFLINE_MESSAGE) return MEDIA_MESSAGES.uploadNetwork;
  return error.message;
}

export function retentionText(days: number): string {
  return days === 0 ? "auto-removes soon" : `auto-removes in ${days} ${countWord(days, "day", "days")}`;
}

function formatBytes(bytes: number): string {
  if (bytes === 0) return "0 B";
  const k = 1024;
  const sizes = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  const value = bytes / Math.pow(k, i);
  return `${value.toFixed(1)} ${sizes[i]}`;
}

/** Same list the file input is given; dropped files are held to it too. */
export const MEDIA_ACCEPT = "video/*,image/*";

/**
 * The one check a dropped file and the Upload press both make, before the
 * upload. A HEIC photo the browser gave no type is converted later, not
 * refused here. R46 review: the type is judged as /u judges it (uploadTypeOf:
 * a typeless "photo.jpg" is a JPEG), and one that can't be told gets the
 * shared sentence with the step that works.
 */
export function libraryFileProblem(file: { name: string; type: string }): string | null {
  if (isHeicFile(file)) return null;
  const type = uploadTypeOf(file);
  if (type === "") return unknownTypeMessage(file.name);
  if (!type.startsWith("image/") && !type.startsWith("video/")) return "Only image or video files can be added to the library.";
  return null;
}

/** The first dropped file, or the plain error the upload itself gives for a type it would refuse. */
export function pickDroppedFile(files: ArrayLike<File>): { file?: File; error?: string } {
  const file = files[0];
  if (!file) return {};
  const problem = libraryFileProblem(file);
  return problem ? { error: problem } : { file };
}

/**
 * Hands the picked file on and empties the input. The upload uses the file
 * held in state, so the input never needs to keep it, and an empty input means
 * picking the same file again (after a drag and drop chose another) still
 * fires a change; otherwise the browser stays silent and the dropped file
 * would be the one uploaded.
 */
export function takePickedFile(input: { files: ArrayLike<File> | null; value: string }, onFile: (file: File) => void): void {
  const next = input.files?.[0];
  if (next) onFile(next);
  input.value = "";
}

/**
 * Styled picker for "Upload new media". The real file input stays (visually
 * hidden, still focusable) inside its label, so keyboard and screen readers
 * work as before; the bordered area adds drag and drop.
 */
export function MediaFilePicker({
  file,
  inputKey,
  onFile,
  onReject,
}: {
  file: File | null;
  inputKey: number;
  onFile: (file: File) => void;
  onReject: (message: string) => void;
}) {
  const [dragging, setDragging] = useState(false);
  function handleDrop(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    setDragging(false);
    const picked = pickDroppedFile(event.dataTransfer.files);
    if (picked.error) onReject(picked.error);
    else if (picked.file) onFile(picked.file);
  }
  return (
    <div
      onDragOver={(event) => {
        event.preventDefault();
        setDragging(true);
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={handleDrop}
      className={`relative flex flex-col items-center gap-2 rounded-lg border-2 border-dashed px-4 py-6 text-center transition-colors focus-within:ring-2 focus-within:ring-ring ${
        dragging ? "border-primary bg-primary/5" : "border-border"
      }`}
    >
      <UploadCloud className="h-8 w-8 text-muted-foreground" aria-hidden="true" />
      <input
        key={inputKey}
        id="media-file"
        type="file"
        accept={MEDIA_ACCEPT}
        className="peer sr-only"
        onChange={(event) => takePickedFile(event.target, onFile)}
      />
      <label
        htmlFor="media-file"
        className="inline-flex cursor-pointer items-center rounded-md border border-border bg-background px-3 py-1.5 text-sm font-medium hover:bg-muted peer-focus-visible:ring-2 peer-focus-visible:ring-ring"
      >
        Choose a photo or video
      </label>
      <p className="text-xs text-muted-foreground">or drag it here</p>
      {file && (
        <p className="text-sm font-medium break-all">
          {file.name} <span className="font-normal text-muted-foreground">&middot; {formatBytes(file.size)}</span>
        </p>
      )}
    </div>
  );
}

/** Thumbnail for a single item: image preview, video frame + play affordance,
 * or a generic file icon fallback. Opens the stored file in a new tab (the
 * existing public storage URL — no new endpoint required). */
function MediaThumbnail({ item, name }: { item: MediaItemDto; name: string }) {
  const [imageFailed, setImageFailed] = useState(false);
  const isImage = item.mimeType.startsWith("image/");
  const isVideo = item.mimeType.startsWith("video/");

  return (
    <ExternalLink
      href={item.storageLocation}
      hintClassName="pointer-events-none absolute bottom-1 left-1 rounded bg-background/85 px-1.5 py-0.5 text-foreground"
      className="relative block aspect-square w-full overflow-hidden bg-muted outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
    >
      {isImage && !imageFailed ? (
        <Image
          src={item.storageLocation}
          alt=""
          fill
          unoptimized
          sizes="(min-width: 1024px) 25vw, (min-width: 640px) 33vw, 50vw"
          className="object-cover"
          onError={() => setImageFailed(true)}
        />
      ) : isVideo ? (
        <>
          <video
            src={item.storageLocation}
            muted
            playsInline
            preload="metadata"
            tabIndex={-1}
            aria-hidden
            className="h-full w-full object-cover"
          />
          <div
            aria-hidden
            className="pointer-events-none absolute inset-0 flex items-center justify-center bg-slate-950/15"
          >
            <PlayCircle className="h-10 w-10 text-white drop-shadow-md" />
          </div>
        </>
      ) : (
        <div className="flex h-full w-full items-center justify-center text-muted-foreground">
          {isImage ? (
            <ImageOff aria-hidden className="h-8 w-8" />
          ) : (
            <FileIcon aria-hidden className="h-8 w-8" />
          )}
        </div>
      )}
      <span className="sr-only">{`Open ${name}`}</span>
    </ExternalLink>
  );
}

/** A video the browser could not read frames from: the planner skips it. */
export const AUTO_FILL_FAILED_TEXT = "Can't be auto-used: open it in Create to post it.";

type VideoRead = { frames: string[]; durationSec: number | null };
interface FrameDeps {
  read: (source: File | string) => Promise<VideoRead>;
  fetch: (url: string, init: RequestInit) => Promise<Response>;
}
const browserFrameDeps: FrameDeps = {
  read: (source) => readVideoForAutoFill(source),
  fetch: (url, init) => fetchOrNoAnswer(url, init),
};

/** Backfill reaches back as far as the auto-fill pool does. */
const BACKFILL_DAYS = 60;
const BACKFILL_MAX_VIDEOS = 3;

/** Reads a video and stores its frames; no frames is sent as a failed capture so the planner stops waiting for them. */
export async function putVideoFrames(
  id: string,
  workspaceId: string,
  read: FrameDeps["read"],
  fetchFn: FrameDeps["fetch"],
  source: File | string,
): Promise<void> {
  const { frames, durationSec } = await read(source);
  await fetchFn(`/api/media/${encodeURIComponent(id)}/frames`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(frames.length > 0 ? { workspaceId, frames, durationSec } : { workspaceId, captureFailed: true }),
  });
}

/** After a video is registered. Never throws: the upload already succeeded and must not show an error for this. */
export async function captureFramesAfterUpload(
  file: File,
  id: string,
  workspaceId: string,
  deps: FrameDeps = browserFrameDeps,
): Promise<void> {
  if (!file.type.startsWith("video/")) return;
  try {
    await putVideoFrames(id, workspaceId, deps.read, deps.fetch, file);
  } catch {
    // Left "missing": the next page load tries again from the stored file.
  }
}

/** Up to 3 videos on the loaded page that still lack frames and were added in the last 60 days. */
export function pickBackfillCandidates(items: MediaItemDto[], now: Date): MediaItemDto[] {
  const oldest = now.getTime() - BACKFILL_DAYS * 24 * 60 * 60 * 1000;
  return items
    .filter((item) => item.autoFillFrames === "missing" && new Date(item.createdAt).getTime() >= oldest)
    .slice(0, BACKFILL_MAX_VIDEOS);
}

/** Older videos, one after another (never in parallel: each load decodes a video). A failure skips that video. */
export async function backfillVideoFrames(
  items: MediaItemDto[],
  workspaceId: string,
  deps: FrameDeps = browserFrameDeps,
  now: Date = new Date(),
): Promise<void> {
  for (const item of pickBackfillCandidates(items, now)) {
    try {
      await putVideoFrames(item.id, workspaceId, deps.read, deps.fetch, item.storageLocation);
    } catch {
      // Stays "missing" and is tried again on the next page load.
    }
  }
}

/** The card's Undo (and the mark itself): PATCH leaveOutOfAutoFill. Null when the server accepted it, else what to tell the person. */
export async function setLeftOutOfAutoFill(
  id: string,
  workspaceId: string,
  leaveOut: boolean,
  fetchFn: FrameDeps["fetch"] = browserFrameDeps.fetch,
): Promise<string | null> {
  const fallback = "Couldn't take this file back into auto-fill. Try again.";
  try {
    const response = await fetchFn(`/api/media/${encodeURIComponent(id)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ workspaceId, leaveOutOfAutoFill: leaveOut }),
    });
    if (response.ok) return null;
    const { error } = (await response.json()) as { error?: unknown };
    return typeof error === "string" ? error : fallback;
  } catch {
    return fallback;
  }
}

interface MediaCardProps {
  item: MediaItemDto;
  /** The card's place in the grid, from 1: its controls' names carry it (pickerItemName). */
  position: number;
  onReuse: (item: MediaItemDto) => void;
  onDeleteRequest: (item: MediaItemDto) => void;
  selected: boolean;
  /** False once 20 are ticked: an unticked box then waits (Add many takes 20). */
  canSelect: boolean;
  onToggleSelect: (item: MediaItemDto) => void;
  /** Takes the file back into auto-fill; shown only on a card that is left out. */
  onUndoLeftOut?: (item: MediaItemDto) => void;
}

export function MediaCard({ item, position, onReuse, onDeleteRequest, selected, canSelect, onToggleSelect, onUndoLeftOut }: MediaCardProps) {
  const name = pickerItemName(item, position);
  // null for a file the sweep will not remove as things stand (R77-L: no post
  // refers to it, or one that hasn't gone out uses it; retentionStart in
  // server/jobs/mediaRetention.ts); 0 means "eligible for removal now".
  const retentionDays = daysUntilRemoval(item.removalCountsFrom ?? null, RETENTION_DAYS, new Date());

  return (
    <Card className="relative overflow-hidden">
      <MediaThumbnail item={item} name={name} />
      <span className="absolute left-2 top-2 rounded bg-background/90 p-1">
        <input
          type="checkbox"
          className="h-5 w-5"
          checked={selected}
          disabled={!selected && !canSelect}
          onChange={() => onToggleSelect(item)}
          aria-label={`Select ${name} for Add many`}
        />
      </span>
      <div className="space-y-2 p-3">
        <div className="space-y-0.5">
          <p
            className="truncate text-sm font-medium text-foreground"
            title={item.originalFilename}
          >
            {item.originalFilename}
          </p>
          <p className="text-xs text-muted-foreground">
            {formatBytes(item.sizeBytes)}
            {" · "}
            <time dateTime={item.createdAt}>
              {new Date(item.createdAt).toLocaleDateString()}
            </time>
            {retentionDays !== null && (
              <>
                {" · "}
                {retentionText(retentionDays)}
              </>
            )}
          </p>
          {item.autoFillFrames === "failed" && (
            <p className="break-words text-xs text-muted-foreground">{AUTO_FILL_FAILED_TEXT}</p>
          )}
          {item.leftOutOfAutoFill && (
            <p className="flex items-center gap-2 text-xs text-muted-foreground">
              <span>Left out of auto-fill</span>
              <button
                type="button"
                className="font-medium text-foreground underline underline-offset-2 hover:no-underline"
                aria-label={`Undo: take ${name} back into auto-fill`}
                onClick={() => onUndoLeftOut?.(item)}
              >
                Undo
              </button>
            </p>
          )}
          {/* R57 client-journey-2 L1: the card is the only place the owner reads
              the client's note (at most 200 characters), so both are shown whole. */}
          {item.clientSenderName !== undefined && (
            <>
              <p className="break-words text-xs font-medium text-foreground">
                From {item.clientSenderName ?? "your client"}
              </p>
              {item.clientNote ? (
                <p className="whitespace-pre-line break-words text-xs text-muted-foreground">
                  {item.clientNote}
                </p>
              ) : null}
            </>
          )}
        </div>
        {/* R5-pages M3: on a phone the card is half the screen wide, so the
            buttons stack and Delete keeps its word; from sm they share a row
            and the Use label is cut rather than pushing Delete out. */}
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="w-full min-w-0 sm:w-auto sm:flex-1"
            aria-label={`Use in new post ${name}`}
            onClick={() => onReuse(item)}
          >
            <Repeat className="h-3.5 w-3.5 shrink-0" aria-hidden />
            <span className="truncate">Use in new post</span>
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="w-full flex-shrink-0 text-muted-foreground hover:text-destructive sm:h-8 sm:w-8 sm:px-0"
            aria-label={`Delete ${name}`}
            onClick={() => onDeleteRequest(item)}
          >
            <Trash2 className="h-4 w-4" aria-hidden />
            <span className="sm:sr-only">Delete</span>
          </Button>
        </div>
      </div>
    </Card>
  );
}

interface UploadLinkDto {
  /** R79-O: sent back by Replace and Turn off; an answer from before it has none. */
  id?: string;
  /** null when the stored token cannot be opened; Replace makes a new one. */
  url: string | null;
  uploadCount: number;
  lastUsedAt: string | null;
  createdAt: string;
}

/** R41 pages L6: what the card says when the owner's read of the link fails. */
export const UPLOAD_LINK_LOAD_OFFLINE_TEXT =
  "We couldn't reach Vibe Socials to load the client upload link. Check your connection and try again.";
export const UPLOAD_LINK_LOAD_FAILED_TEXT = "We couldn't load the client upload link. Try again in a moment.";

/**
 * R79-O: Create's and Replace's body: the link shown (`replacesId`, null for
 * none), so the route never turns off a newer link a co-owner made (it answers
 * LINK_REPLACED). A link from an older answer has no id: none sent.
 */
export function uploadLinkCreateBody(workspaceId: string, link: UploadLinkDto | null): { workspaceId: string; replacesId?: string | null } {
  if (link === null) return { workspaceId, replacesId: null };
  return link.id ? { workspaceId, replacesId: link.id } : { workspaceId };
}

/** R79-O: Turn off's body: the id of the link shown, so only that link goes off. */
export function uploadLinkTurnOffBody(workspaceId: string, link: UploadLinkDto | null): { workspaceId: string; id?: string } {
  return link?.id ? { workspaceId, id: link.id } : { workspaceId };
}

/**
 * Client upload link (2026-11-10): owners make, copy, replace or turn off the
 * workspace's link here. The owner-only GET answers a member 403, and then the
 * panel is not shown at all. R41 pages L6: only then; any other failed read
 * shows the card's LoadError with Retry, so an owner never finds it missing. Every call carries the workspace this page was
 * rendered for: if another tab switched workspace, the routes answer 409 and
 * the panel shows their sentence instead of acting on the other workspace.
 */
export function UploadLinkPanel({ workspaceId }: { workspaceId: string }) {
  const toast = useToast();
  const [state, setState] = useState<"loading" | "hidden" | "ready" | "changed" | "failed">("loading");
  const [loadError, setLoadError] = useState(UPLOAD_LINK_LOAD_FAILED_TEXT);
  // Bumped by Retry, so the read runs again.
  const [attempt, setAttempt] = useState(0);
  const [changedMessage, setChangedMessage] = useState("");
  const [pausedByPlan, setPausedByPlan] = useState(false);
  const [workspaceBlocked, setWorkspaceBlocked] = useState<string | null>(null);
  // R86-A fix round 1: the owner GET's sentence when the link takes no files.
  const [noFilesNotice, setNoFilesNotice] = useState<string | null>(null);
  const [link, setLink] = useState<UploadLinkDto | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState<"replace" | "off" | null>(null);
  const copyRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const response = await fetchOrNoAnswer(
          `/api/workspaces/upload-link?workspaceId=${encodeURIComponent(workspaceId)}`,
        );
        const data = (await response.json().catch(() => null)) as
          | {
              link?: UploadLinkDto | null;
              error?: string;
              code?: unknown;
              pausedByPlan?: boolean;
              workspaceBlocked?: string;
              noFilesNotice?: string;
            }
          | null;
        if (cancelled) return;
        if (response.status === 409) {
          // R41 second look L2: the shared switch sentence, so LoadError's step is Reload page.
          setChangedMessage(pageWorkspaceRefusalText(data?.code) ?? WORKSPACE_CHANGED_SAVE_MESSAGE);
          setState("changed");
          return;
        }
        if (response.status === 403) {
          setState("hidden");
          return;
        }
        if (response.status === 401) {
          setLoadError(SIGNED_OUT_ERROR);
          setState("failed");
          return;
        }
        if (!response.ok || !data || !("link" in data)) {
          // A page without its workspace id: LoadError's step is Reload page.
          setLoadError(pageWorkspaceRefusalText(data?.code) ?? UPLOAD_LINK_LOAD_FAILED_TEXT);
          setState("failed");
          return;
        }
        setLink(data.link ?? null);
        setPausedByPlan(data?.pausedByPlan === true);
        setWorkspaceBlocked(typeof data?.workspaceBlocked === "string" ? data.workspaceBlocked : null);
        setNoFilesNotice(typeof data?.noFilesNotice === "string" ? data.noFilesNotice : null);
        setState("ready");
      } catch (error) {
        if (cancelled) return;
        setLoadError(isNoConnection(error) ? UPLOAD_LINK_LOAD_OFFLINE_TEXT : UPLOAD_LINK_LOAD_FAILED_TEXT);
        setState("failed");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [workspaceId, attempt]);

  // client-journey L1: after a lost answer the panel reads the link again, so
  // it shows the one that works. A failed read keeps what is shown; the
  // sentence says to reload.
  const readLink = useCallback(async () => {
    try {
      const response = await fetch(`/api/workspaces/upload-link?workspaceId=${encodeURIComponent(workspaceId)}`);
      const data = (await response.json().catch(() => null)) as { link?: UploadLinkDto | null } | null;
      if (response.ok && data && "link" in data) setLink(data.link ?? null);
    } catch {
      // Still no connection: the sentence already says to reload.
    }
  }, [workspaceId]);

  // Create and Replace are the same call: the server revokes the link shown.
  const makeLink = useCallback(async () => {
    let response: Response;
    try {
      response = await fetchOrNoAnswer("/api/workspaces/upload-link", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(uploadLinkCreateBody(workspaceId, link)),
      });
    } catch (error) {
      if (isNoAnswer(error)) void readLink();
      throw error;
    }
    const data = (await response.json().catch(() => null)) as
      | { link?: UploadLinkDto; error?: string; code?: unknown }
      | null;
    if (response.status === 409 && data?.code === "LINK_REPLACED") {
      // R79-O: a co-owner made a newer link meanwhile; it stays on. The dialog
      // closes and the card shows that link.
      toast.error(data.error ?? "A newer upload link was made since this page loaded. Check the link shown now.");
      void readLink();
      return;
    }
    if (!response.ok || !data?.link) {
      if (data?.error) {
        toast.error(data.error);
      } else if (response.status >= 500 || response.ok) {
        toast.error(UPLOAD_LINK_MAYBE_MADE_MESSAGE);
        void readLink();
      } else {
        toast.error("Couldn't make the link. Try again.");
      }
      throw new ConfirmFailureShown("CREATE_FAILED");
    }
    setLink(data.link);
    toast.success("New link ready. Copy it and send it to your client.");
  }, [link, readLink, toast, workspaceId]);

  const turnOff = useCallback(async () => {
    let response: Response;
    try {
      response = await fetchOrNoAnswer("/api/workspaces/upload-link", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(uploadLinkTurnOffBody(workspaceId, link)),
      });
    } catch (error) {
      if (isNoAnswer(error)) void readLink();
      throw error;
    }
    if (!response.ok) {
      const data = (await response.json().catch(() => null)) as { error?: string; code?: unknown } | null;
      if (response.status === 409 && data?.code === "LINK_REPLACED") {
        // R79-O: a co-owner replaced it meanwhile; that link stays on.
        toast.error(data.error ?? "This upload link was already replaced. Check the link shown now.");
        void readLink();
        return;
      }
      // A 409 carries the library's "switched workspace" sentence: shown as is.
      if (data?.error) {
        toast.error(data.error);
      } else if (response.status >= 500) {
        toast.error(UPLOAD_LINK_MAYBE_OFF_MESSAGE);
        void readLink();
      } else {
        toast.error("Couldn't turn the link off. Try again.");
      }
      throw new ConfirmFailureShown("REVOKE_FAILED");
    }
    setLink(null);
    toast.success("The link is off. It no longer works.");
  }, [link, readLink, toast, workspaceId]);

  async function handleCreate(event?: MouseEvent<HTMLButtonElement>) {
    const pressed = event?.currentTarget ?? null;
    setBusy(true);
    try {
      await makeLink();
      // R27 MM3: Create link is replaced by the new link; focus goes to its Copy button.
      focusAfterPress(pressed, () => copyRef.current);
    } catch (error) {
      const text = confirmFailureText(error, UPLOAD_LINK_MAYBE_MADE_MESSAGE);
      if (text) toast.error(text);
    } finally {
      setBusy(false);
    }
  }

  async function copyUrl() {
    if (!link?.url) return;
    try {
      await navigator.clipboard.writeText(link.url);
      toast.success("Link copied.");
    } catch {
      toast.error("Couldn't copy the link. Copy it by hand instead.");
    }
  }

  if (state === "changed") {
    return (
      <Alert variant="warning" title="Client upload link">
        {/* A refusal: LoadError offers Reload page, never Retry. */}
        <LoadError message={changedMessage} onRetry={() => window.location.reload()} />
      </Alert>
    );
  }
  if (state === "failed") {
    return (
      <Alert variant="danger" title="Couldn't load the client upload link">
        <LoadError
          message={loadError}
          onRetry={() => {
            setState("loading");
            setAttempt((count) => count + 1);
          }}
        />
      </Alert>
    );
  }
  // After Retry, a line in the card's place says it is loading, and takes focus (LoadError).
  // AnnouncedText, as Team's, since this view comes and goes.
  if (state === "loading" && attempt > 0) {
    return <AnnouncedText className="sr-only" text="Loading the client upload link…" />;
  }
  if (state !== "ready") return null;

  return (
    <UploadLinkPanelView
      link={link}
      busy={busy}
      onCreate={handleCreate}
      onCopy={copyUrl}
      copyRef={copyRef}
      onReplace={() => setConfirm("replace")}
      onTurnOff={() => setConfirm("off")}
      pausedByPlan={pausedByPlan}
      workspaceBlocked={workspaceBlocked}
      noFilesNotice={noFilesNotice}
      dialog={
        <ConfirmDialog
          open={confirm !== null}
          onOpenChange={(open) => {
            if (!open) setConfirm(null);
          }}
          title={confirm === "replace" ? "Replace the client upload link?" : "Turn off the client upload link?"}
          description={
            confirm === "replace"
              ? "The old link stops working. Anyone using it will need the new one."
              : "The old link stops working. Files already sent stay in your library."
          }
          confirmText={confirm === "replace" ? "Replace link" : "Turn off"}
          destructive
          onConfirm={confirm === "replace" ? makeLink : turnOff}
          unreachableText={confirm === "replace" ? UPLOAD_LINK_MAYBE_MADE_MESSAGE : UPLOAD_LINK_MAYBE_OFF_MESSAGE}
        />
      }
    />
  );
}

export interface UploadLinkPanelViewProps {
  link: UploadLinkDto | null;
  busy: boolean;
  onCreate: (event?: MouseEvent<HTMLButtonElement>) => void;
  onCopy: () => void;
  /** The new link's Copy button, which takes focus after Create link. */
  copyRef?: Ref<HTMLButtonElement>;
  onReplace: () => void;
  onTurnOff: () => void;
  /** The confirm dialog, rendered inside the card. */
  dialog?: React.ReactNode;
  /** P1: the owner GET's pausedByPlan: the plan does not include client links. */
  pausedByPlan?: boolean;
  /** R21: the owner GET's sentence when the workspace is paused or its plan has ended. */
  workspaceBlocked?: string | null;
  /** R86-A fix round 1: the owner GET's sentence when the link takes no files (no owner has confirmed). */
  noFilesNotice?: string | null;
}

/** The panel as it renders, from its state (P1 fix round 1: testable without a browser). */
export function UploadLinkPanelView({
  link,
  busy,
  onCreate,
  onCopy,
  onReplace,
  onTurnOff,
  copyRef,
  dialog = null,
  pausedByPlan = false,
  workspaceBlocked = null,
  noFilesNotice = null,
}: UploadLinkPanelViewProps) {
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Client upload link</CardTitle>
        <CardDescription>
          Give this link to a client. They can send photos and videos from their phone without an
          account, and the files land here. Anyone who has the link can use it, so send it only to your
          client.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {link === null ? (
          workspaceBlocked ? (
            <p className="text-sm text-muted-foreground">{workspaceBlocked}</p>
          ) : pausedByPlan ? (
            <ClientLinkPlanNotice paused={false} />
          ) : (
            <Button type="button" loading={busy} onClick={onCreate}>
              Create link
            </Button>
          )
        ) : (
          <>
            {/* P1 and R21: a paused link's address answers "not active", so it is not offered to copy. */}
            {workspaceBlocked ? (
              <p className="text-sm text-muted-foreground">{workspaceBlocked}</p>
            ) : pausedByPlan ? (
              <ClientLinkPlanNotice paused />
            ) : link.url ? (
              <div className="flex gap-2">
                <Input
                  readOnly
                  value={link.url}
                  aria-label="Client upload link"
                  onFocus={(event) => event.currentTarget.select()}
                />
                <Button ref={copyRef} type="button" variant="outline" onClick={onCopy}>
                  <Copy className="h-4 w-4" aria-hidden />
                  Copy
                </Button>
              </div>
            ) : (
              <p className="text-sm text-muted-foreground">
                This link can&apos;t be shown again. Replace it to get a new one.
              </p>
            )}
            {noFilesNotice ? <p className="text-sm text-foreground">{noFilesNotice}</p> : null}
            <p className="text-sm text-muted-foreground">
              {link.uploadCount === 1
                ? "1 file has come through this link."
                : `${link.uploadCount} files have come through this link.`}
            </p>
            <div className="flex flex-wrap gap-2">
              {workspaceBlocked || pausedByPlan ? null : (
                <Button type="button" variant="outline" size="sm" onClick={onReplace}>
                  Replace link
                </Button>
              )}
              <Button type="button" variant="ghost" size="sm" onClick={onTurnOff}>
                Turn off
              </Button>
            </div>
          </>
        )}
      </CardContent>
      {dialog}
    </Card>
  );
}

export function MediaLibrary({ workspaceId }: { workspaceId: string }) {
  const toast = useToast();
  const announce = useAnnounce();
  const router = useRouter();

  const [items, setItems] = useState<MediaItemDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // The last Load more failure's sentence (shown as a toast), or null.
  const [loadMoreError, setLoadMoreError] = useState<string | null>(null);
  // 2026-11-01 scale audit (W11): GET /api/media is paged (60 per page).
  // `nextCursor` is the opaque token for the next, older page — null once the
  // last page is loaded (which hides "Load more"); `loadingMore` guards and
  // spins that button.
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);

  const [file, setFile] = useState<File | null>(null);
  const [baseCaption, setBaseCaption] = useState("");
  // R65 pages-b L2: the box stays usable during an upload, so the POST reads
  // the caption as it is once the upload ends, not as it was at the press.
  const captionRef = useRef(baseCaption);
  useEffect(() => {
    captionRef.current = baseCaption;
  }, [baseCaption]);
  // The file as it is now, so the success reset clears only the file that was sent.
  const fileRef = useRef(file);
  useEffect(() => {
    fileRef.current = file;
  }, [file]);
  // R66 pages-b L1: the file being uploaded, and the caption as it was when
  // another file was picked during that upload (null when none was). What is
  // typed after the pick is for the new file, so the POST sends this instead.
  const uploadingFileRef = useRef<File | null>(null);
  const captionAtPickRef = useRef<string | null>(null);
  const pickFile = useCallback((picked: File) => {
    if (uploadingFileRef.current !== null && picked !== uploadingFileRef.current && captionAtPickRef.current === null) {
      captionAtPickRef.current = captionRef.current;
    }
    setFile(picked);
  }, []);
  // 2026-11-01 scale audit (jobs, event size): over the 10,000-character cap, which
  // POST /api/media rejects - blocks Upload (lib/captionLimits.ts).
  const captionOver = captionCounter(baseCaption).over;
  const [uploading, setUploading] = useState(false);
  // 0-100 while a Blob upload is in flight; null when idle. Mirrors
  // create-post-form.tsx's identically-named upload-progress state.
  const [uploadProgress, setUploadProgress] = useState<number | null>(null);
  const [fileInputKey, setFileInputKey] = useState(0);

  // Delete confirmation (Roadmap Phase 2). `deleteTarget` doubles as the
  // dialog's open/closed flag (open whenever it's non-null) so there's no
  // separate boolean to keep in sync.
  const [deleteTarget, setDeleteTarget] = useState<MediaItemDto | null>(null);
  // R96-O item 2: the route's sentence that failed posts use the file, shown in the dialog for this opening.
  const [failedPostsLine, setFailedPostsLine] = useState<string | null>(null);
  // Ticked for "Schedule with Add many".
  const [selected, setSelected] = useState<Set<string>>(new Set());

  // Does the actual fetch/parse. Deliberately does NOT reset `loading`/`error`
  // at the top: `loading`/`error` already start `true`/`null` from useState,
  // so the mount-time effect below never calls setState synchronously within
  // the effect body itself (that would trip react-hooks/set-state-in-effect)
  // — the first state update happens only after the `await` below. The
  // Retry button (a normal event handler, not an effect) resets the state
  // itself before calling this. `setLoading(false)` lives in `finally` (a
  // single call site) so every exit path — success, handled error, thrown
  // error — clears it the same way.
  const fetchItems = useCallback(async () => {
    try {
      // R32 publishing L1: the workspace the library was drawn for; the route's
      // refusal sentence (another tab switched) is shown in place of the list.
      const response = await fetch(withWorkspaceId("/api/media", workspaceId));
      const data = (await response.json().catch(() => null)) as ListResponse | null;

      if (!response.ok) {
        setError((data as { error?: string } | null)?.error ?? MEDIA_MESSAGES.loadFailed);
        return;
      }

      // First page only: replaces the list (this also serves Retry). Later
      // pages are appended by handleLoadMore below.
      const list = Array.isArray(data?.items) ? data!.items : [];
      setItems(list);
      setNextCursor(typeof data?.nextCursor === "string" ? data.nextCursor : null);
    } catch {
      setError(MEDIA_MESSAGES.loadNetwork);
    } finally {
      setLoading(false);
    }
  }, [workspaceId]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- load-on-mount effect; pre-existing pattern newly flagged by react-hooks 7.1 (required by eslint-config-next 16.4)
    void fetchItems();
  }, [fetchItems]);

  // Once per page load, after the first list arrives: older videos get their frames.
  const backfilledRef = useRef(false);
  useEffect(() => {
    if (loading || backfilledRef.current) return;
    backfilledRef.current = true;
    void backfillVideoFrames(items, workspaceId);
  }, [loading, items, workspaceId]);

  const handleUndoLeftOut = useCallback(
    async (item: MediaItemDto) => {
      const refusal = await setLeftOutOfAutoFill(item.id, workspaceId, false);
      if (refusal) {
        toast.error(refusal);
        return;
      }
      setItems((prev) => prev.map((entry) => (entry.id === item.id ? { ...entry, leftOutOfAutoFill: false } : entry)));
    },
    [toast, workspaceId],
  );

  const handleRetry = useCallback(() => {
    setLoading(true);
    setError(null);
    void fetchItems();
  }, [fetchItems]);

  // Fetches the next OLDER page and appends it, de-duped by id (a locally
  // prepended upload can also appear on a later page). The cursor is a
  // position in (createdAt desc, id desc), not a row reference, so deleting or
  // uploading items between pages neither skips nor repeats anything. A failed
  // fetch keeps the loaded list AND the cursor so the button stays for a retry.
  const handleLoadMore = useCallback(async () => {
    if (!nextCursor || loadingMore) return;
    setLoadingMore(true);
    setLoadMoreError(null);
    try {
      const response = await fetch(withWorkspaceId(`/api/media?cursor=${encodeURIComponent(nextCursor)}`, workspaceId));
      const data = (await response.json().catch(() => null)) as
        | ListResponse
        | { error?: string }
        | null;

      if (!response.ok) {
        // Kept so a switch refusal turns Load more into Reload page (LoadMoreButton).
        const message = (data as { error?: string } | null)?.error ?? MEDIA_MESSAGES.loadMoreFailed;
        setLoadMoreError(message);
        toast.error(message);
        return;
      }

      const page = data as ListResponse | null;
      const list = Array.isArray(page?.items) ? page.items : [];
      setItems((prev) => appendMediaPage(prev, list));
      setNextCursor(typeof page?.nextCursor === "string" ? page.nextCursor : null);
    } catch {
      toast.error(MEDIA_MESSAGES.loadMoreNetwork);
    } finally {
      setLoadingMore(false);
    }
  }, [nextCursor, loadingMore, toast, workspaceId]);

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();

    if (!file) {
      toast.error(MEDIA_MESSAGES.noFile);
      return;
    }

    // Client-side guard first, ahead of the (bandwidth-costing) upload —
    // mirrors the server-side check in POST /api/media so a mismatched file
    // never reaches the blob store.
    const typeProblem = libraryFileProblem(file);
    if (typeProblem) {
      toast.error(typeProblem);
      return;
    }

    // Same reason: an over-long caption would 400 AFTER the upload.
    if (captionOver) {
      toast.error(captionTooLongMessage("Caption"));
      return;
    }

    setUploading(true);
    setUploadProgress(0);
    uploadingFileRef.current = file;
    captionAtPickRef.current = null;

    try {
      // iPhone HEIC -> JPEG, big photos shrunk, unsupported types refused with
      // a clear message, all before the upload (lib/prepareUploadFile.ts).
      const prepared = await prepareUploadFile(file);
      // A full workspace storage reaches the user as its own sentence, not as
      // the blob client's generic token failure (lib/uploadFailure.ts).
      const blob = await upload(generateBlobKey(prepared), prepared, {
        access: "public",
        handleUploadUrl: uploadRouteUrl(workspaceId),
        clientPayload: uploadSizePayload(prepared),
        onUploadProgress: (progressEvent) => setUploadProgress(progressEvent.percentage),
      }).catch(async (uploadError: unknown) => {
        throw await explainUploadFailure(uploadError, workspaceId);
      });

      const sentCaption = captionAtPickRef.current ?? captionRef.current;
      const response = await fetchOrNoAnswer("/api/media", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        // 2026-11-02 scale audit (correctness): sends the workspace this page was
        // rendered for, so an upload from a stale tab (workspace switched in
        // another tab) is refused with 409 and the server's message is toasted
        // below, instead of landing in the new workspace's library.
        body: JSON.stringify(
          buildMediaCreateBody({
            blobUrl: blob.url,
            filename: prepared.name,
            mimeType: prepared.type,
            sizeBytes: prepared.size,
            baseCaption: sentCaption,
            workspaceId,
          }),
        ),
      });

      const data = (await response.json().catch(() => null)) as
        | CreateResponse
        | { error?: string }
        | null;

      if (!response.ok) {
        toast.error(mediaSaveFailureText(response.status, data as { error?: string } | null));
        return;
      }

      const created = (data as CreateResponse).mediaItem;
      // No re-fetch: the new upload is the newest item, so it goes on top.
      setItems((prev) => prependMediaItem(prev, created));
      // Fire and forget: frames are for the weekly auto-fill and never hold up or fail the upload.
      void captureFramesAfterUpload(prepared, created.id, workspaceId);
      // Only what was sent is cleared: a caption typed or a file picked since stays.
      // R65 fix review L1: the input is rebuilt only with the sent file, so a
      // file picked meanwhile keeps its input and the keyboard focus on it.
      if (fileRef.current === file) {
        setFile(null);
        setFileInputKey((key) => key + 1);
      }
      setBaseCaption((current) => (current === sentCaption ? "" : current));
      toast.success("Media uploaded successfully.");
    } catch (err) {
      toast.error(uploadErrorMessage(err));
    } finally {
      uploadingFileRef.current = null;
      captionAtPickRef.current = null;
      setUploading(false);
      setUploadProgress(null);
    }
  }

  // Roadmap Phase 2: "Use in new post" hands off to the composer's reuse
  // mode via a query param — no local state needed here.
  const handleReuse = useCallback(
    (item: MediaItemDto) => {
      router.push(`/posts/new?mediaItemId=${encodeURIComponent(item.id)}`);
    },
    [router],
  );

  const handleDeleteRequest = useCallback((item: MediaItemDto) => {
    setFailedPostsLine(null);
    setDeleteTarget(item);
  }, []);

  // A deleted file, or one already gone (R32 pages L2), leaves the loaded pages
  // and the Add many choice; nothing is read again. nextCursor stays valid even
  // if it was the last loaded row (see handleLoadMore).
  const forgetItem = useCallback((id: string) => {
    setItems((prev) => removeMediaItem(prev, id));
    setSelected((prev) => {
      const next = new Set(prev);
      next.delete(id);
      return next;
    });
  }, []);

  // Passed as ConfirmDialog's `onConfirm`: it awaits this (showing a busy
  // state) and only closes the dialog if it resolves without throwing — so
  // every failure path below throws AFTER toasting, which keeps the dialog
  // open for the user to retry (see ConfirmDialog's own doc comment).
  const handleConfirmDelete = useCallback(async () => {
    if (!deleteTarget) return;
    const target = deleteTarget;

    let response: Response;
    try {
      // R31 pages L2: with the workspace the library was drawn for (a DELETE has no body).
      // R96-O item 2: once the dialog has said failed posts use it, the delete goes ahead.
      const path = `/api/media/${target.id}${failedPostsLine ? "?failedPostsOk=1" : ""}`;
      response = await fetchOrNoAnswer(withWorkspaceId(path, workspaceId), { method: "DELETE" });
    } catch {
      toast.error(MEDIA_MESSAGES.deleteLost);
      throw new ConfirmFailureShown("DELETE_FAILED");
    }

    if (!response.ok) {
      const data = (await response.json().catch(() => null)) as { error?: string; code?: string } | null;
      // R96-O item 2: failed posts use it. The dialog says so and stays open; the next Delete deletes it.
      if (response.status === 409 && data?.code === "MEDIA_USED_BY_FAILED_POSTS" && typeof data.error === "string") {
        setFailedPostsLine(data.error);
        // R97-F 3: a line added to the description is not read out, so the page's live region says it once.
        announce(data.error);
        throw new ConfirmFailureShown("DELETE_ASKED");
      }
      // The 409 MEDIA_IN_USE sentence names the posts and the step that frees the file.
      toast.error(mediaDeleteFailureText(response.status, data));
      if (response.status === 404) {
        // R31 / R32 pages L2: the file is gone already: the dialog closes and
        // the file leaves the list, as a delete does.
        forgetItem(target.id);
        return;
      }
      throw new ConfirmFailureShown("DELETE_FAILED");
    }

    forgetItem(target.id);
    toast.success("Media deleted.");
  }, [announce, deleteTarget, failedPostsLine, forgetItem, toast, workspaceId]);

  return (
    <div className="space-y-8">
      <UploadLinkPanel workspaceId={workspaceId} />

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Upload new media</CardTitle>
          <CardDescription>
            {/* R97-F 1: every end of a post stamps its files' last use (finishPostJob), which retentionStart counts from. */}
            Add a video or image once, then reuse it across posts. Files are removed 30 days after the last
            post that used them is published, fails, is cancelled or isn&apos;t approved. Files never used in a
            post stay until you delete them.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={handleSubmit} className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="media-file">File</Label>
              <MediaFilePicker
                file={file}
                inputKey={fileInputKey}
                onFile={pickFile}
                onReject={(message) => toast.error(message)}
              />
              {uploadProgress !== null && (
                <div className="mt-2 space-y-1">
                  <div className="flex items-center justify-between text-xs text-muted-foreground">
                    <span>Uploading&hellip;</span>
                    <span>{Math.round(uploadProgress)}%</span>
                  </div>
                  <div
                    role="progressbar"
                    aria-label="Upload progress"
                    aria-valuenow={Math.round(uploadProgress)}
                    aria-valuemin={0}
                    aria-valuemax={100}
                    className="h-2 w-full overflow-hidden rounded-full bg-muted"
                  >
                    <div
                      className="h-full rounded-full bg-primary transition-all duration-200"
                      style={{ width: `${uploadProgress}%` }}
                    />
                  </div>
                </div>
              )}
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="media-caption">Base caption</Label>
              <Textarea
                id="media-caption"
                value={baseCaption}
                onChange={(event) => setBaseCaption(event.target.value)}
                rows={3}
                placeholder="Optional base caption to reuse across posts"
                aria-invalid={captionOver || undefined}
                aria-describedby="media-caption-count"
              />
              <CaptionCounter id="media-caption-count" text={baseCaption} />
            </div>
            <div className="flex justify-end">
              <Button type="submit" loading={uploading} disabled={captionOver}>
                Upload
              </Button>
            </div>
          </form>
        </CardContent>
      </Card>

      <section aria-labelledby="your-media-heading">
        <h2
          id="your-media-heading"
          className="mb-4 text-lg font-semibold text-foreground"
        >
          Your media
        </h2>

        {/* R30 PP2: status lines stay on the page from the first render; only their text changes. */}
        <p role="status" className="sr-only">{loading ? "Loading media library…" : ""}</p>
        {loading ? (
          <>
            <div
              className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4"
              aria-hidden
            >
              {Array.from({ length: 8 }).map((_, index) => (
                <Skeleton key={index} className="aspect-square w-full" />
              ))}
            </div>
          </>
        ) : error ? (
          <Alert variant="danger" title="Couldn't load your media">
            <LoadError message={error} onRetry={handleRetry} />
          </Alert>
        ) : items.length === 0 && nextCursor === null ? (
          // Empty only when nothing is loaded AND no older page remains: after
          // deleting every loaded item there can still be more behind the cursor.
          <EmptyState
            icon={<Images />}
            title="No media yet"
            description="Upload from Create post, or use the form above, to build your library."
          />
        ) : (
          <>
            {selected.size > 0 ? (
              <div className="mb-4 flex flex-wrap items-center gap-3">
                <Button type="button" onClick={() => router.push(bulkHandoffHref([...selected]))}>
                  Schedule with Add many ({selected.size})
                </Button>
                <Button type="button" variant="ghost" onClick={() => setSelected(new Set())}>
                  Clear selection
                </Button>
                {selected.size >= BULK_MAX_FILES ? (
                  <p className="text-sm text-muted-foreground">
                    Add many takes up to {BULK_MAX_FILES} at a time.
                  </p>
                ) : null}
              </div>
            ) : null}
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
              {items.map((item, index) => (
                <MediaCard
                  key={item.id}
                  item={item}
                  position={index + 1}
                  onReuse={handleReuse}
                  onDeleteRequest={handleDeleteRequest}
                  selected={selected.has(item.id)}
                  canSelect={selected.size < BULK_MAX_FILES}
                  onToggleSelect={(picked) => setSelected((current) => toggleMediaSelection(current, picked.id))}
                  onUndoLeftOut={handleUndoLeftOut}
                />
              ))}
            </div>
            {nextCursor !== null ? (
              <div className="mt-4 flex justify-center">
                <LoadMoreButton error={loadMoreError} loading={loadingMore} onLoadMore={handleLoadMore} />
              </div>
            ) : null}
          </>
        )}
      </section>

      <ConfirmDialog
        open={deleteTarget !== null}
        onOpenChange={(open) => {
          if (!open) setDeleteTarget(null);
        }}
        title="Delete this media?"
        description={
          deleteTarget ? (
            <span className="block space-y-2">
              <span className="block">
                &quot;{deleteTarget.originalFilename}&quot; will be removed from your library and can&apos;t be used in new
                posts. This can&apos;t be undone.
              </span>
              {failedPostsLine ? <span className="block font-medium text-foreground">{failedPostsLine}</span> : null}
            </span>
          ) : undefined
        }
        destructive
        onConfirm={handleConfirmDelete}
      />
    </div>
  );
}
