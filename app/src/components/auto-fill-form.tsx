"use client";

import { useState, useSyncExternalStore } from "react";
import type { Platform, WorkspaceRole } from "@prisma/client";

import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { answerLostText } from "@/lib/answerLost";
import { AUTO_FILL_OFFERED_PLATFORMS, AUTO_FILL_POOL_DAYS, type AutoFillSettingsInput } from "@/lib/autoFill";
import { formatDisplayDate } from "@/lib/displayDate";
import { PLAN_FEATURE_MESSAGES } from "@/lib/planFeatures";
import { platformLabel } from "@/lib/platforms";
import { fetchOrNoAnswer, isNoAnswer } from "@/lib/requestNoAnswer";
import { useLeaveWarning } from "@/hooks/useLeaveWarning";
import { SETTINGS_LEAVE_MESSAGE } from "@/lib/leaveWarning";
import type { AutoFillSettingsAnswer } from "@/server/autoFill/settingsAnswer";

/** R28 NN2: the settings may have been saved before the answer was lost. */
export const AUTO_FILL_MAYBE_SAVED_MESSAGE = answerLostText(
  "the auto-fill settings may have been saved",
  "Reload this page to see them.",
);

/** The fill may have started before the answer was lost; it books posts and emails the owners. */
export const AUTO_FILL_MAYBE_STARTED_MESSAGE = answerLostText(
  "the fill may have started",
  "Look in the Queue in a few minutes before you press it again.",
);

export const AUTO_FILL_OWNER_LEFT_SENTENCE =
  "Auto-fill stopped: the owner who turned it on is no longer an owner. Turn it on again to restart it.";

// The zone never changes while the page is open; the server has none to give.
const noSubscription = () => () => {};
const browserZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

/** The Time zone row: "(yours)" when it is the browser's, or when none is stored yet. */
export function timeZoneLine(stored: string | null, browser: string | null): string {
  if (stored === null) return browser ? `${browser} (yours)` : "Your browser's time zone";
  return stored === browser ? `${stored} (yours)` : stored;
}

/** Whether the ticked platforms or the Children choice differ from what is saved; order does not matter. */
export function autoFillUnsaved(
  saved: Pick<AutoFillSettingsAnswer, "platforms" | "includeChildren">,
  current: { platforms: readonly Platform[]; includeChildren: boolean },
): boolean {
  if (saved.includeChildren !== current.includeChildren) return true;
  const a = new Set(saved.platforms);
  const b = new Set(current.platforms);
  return a.size !== b.size || [...a].some((platform) => !b.has(platform));
}

/** Fill now runs the saved settings, so it waits for Save. */
export const AUTO_FILL_SAVE_FIRST_SENTENCE = "Save your changes first: Fill now uses the saved settings.";

/** The last-run line: only a finished or failed run says anything; one still running says nothing. */
export function lastFillLine(run: AutoFillSettingsAnswer["lastRun"]): string | null {
  if (!run) return null;
  if (run.status === "failed") return "The last fill didn't work. Try Fill the next 7 days now.";
  if (run.status !== "done") return null;
  const s = run.postsBooked === 1 ? "" : "s";
  return `Last fill: ${run.postsBooked} post${s} booked, ${formatDisplayDate(run.at)}.`;
}

/** Beside a platform auto-fill can't post to yet; nothing beside one it can. */
export function platformHint(
  answer: Pick<AutoFillSettingsAnswer, "usablePlatforms" | "googleNeedsLocation">,
  platform: Platform,
): string {
  if (answer.usablePlatforms.includes(platform)) return "";
  return platform === "google_business_profile" && answer.googleNeedsLocation
    ? " (left out until an owner chooses its business location under Connections)"
    : " (not connected)";
}

interface FormState {
  enabled: boolean;
  platforms: Platform[];
  includeChildren: boolean;
}

/**
 * What a save sends. Turning auto-fill on records the zone of the browser it
 * was turned on in, since the weekly run fills the owner's local week; any
 * other save keeps the stored zone.
 */
export function autoFillSaveBody(
  saved: Pick<AutoFillSettingsAnswer, "enabled" | "timeZone">,
  next: FormState,
  browser: string,
): AutoFillSettingsInput {
  const turningOn = next.enabled && !saved.enabled;
  return {
    enabled: next.enabled,
    platforms: next.platforms,
    includeChildren: next.includeChildren,
    timeZone: turningOn ? browser : (saved.timeZone ?? browser),
  };
}

async function readJson<T>(response: Response): Promise<T> {
  return (await response.json().catch(() => ({}))) as T;
}

export async function saveAutoFill(
  workspaceId: string,
  body: AutoFillSettingsInput,
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: true; answer: AutoFillSettingsAnswer } | { ok: false; error: string }> {
  try {
    const response = await fetchOrNoAnswer(
      "/api/auto-fill",
      { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ workspaceId, ...body }) },
      fetchImpl,
    );
    const answer = await readJson<AutoFillSettingsAnswer & { error?: string }>(response);
    if (!response.ok) return { ok: false, error: answer.error ?? "Couldn't save weekly auto-fill. Try again." };
    return { ok: true, answer };
  } catch (caught) {
    return { ok: false, error: isNoAnswer(caught) ? AUTO_FILL_MAYBE_SAVED_MESSAGE : "Couldn't save weekly auto-fill. Try again." };
  }
}

export async function fillNowRequest(
  workspaceId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: boolean; text: string }> {
  try {
    const response = await fetchOrNoAnswer(
      "/api/auto-fill/fill-now",
      { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ workspaceId }) },
      fetchImpl,
    );
    const answer = await readJson<{ message?: string; error?: string }>(response);
    if (!response.ok) return { ok: false, text: answer.error ?? "Couldn't start the fill. Try again in a minute." };
    return { ok: true, text: answer.message ?? "Filling the next 7 days." };
  } catch (caught) {
    return { ok: false, text: isNoAnswer(caught) ? AUTO_FILL_MAYBE_STARTED_MESSAGE : "Couldn't start the fill. Try again in a minute." };
  }
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="grid gap-1 sm:grid-cols-[9rem_minmax(0,1fr)] sm:gap-4">
      <div className="text-sm font-medium text-foreground">{label}</div>
      <div className="min-w-0 text-sm text-foreground">{children}</div>
    </div>
  );
}

/**
 * Settings: weekly auto-fill. The page reads the answer on the server and
 * passes it in; every save and Fill now answer replaces it. Owners change it,
 * members see it read-only.
 */
export function AutoFillForm({
  workspaceId,
  role,
  initial,
}: {
  /** The workspace this page was rendered for; the routes refuse any other. */
  workspaceId: string;
  role: WorkspaceRole;
  initial: AutoFillSettingsAnswer;
}) {
  const isOwner = role === "owner";
  const [answer, setAnswer] = useState(initial);
  // Settings' other saves end in router.refresh(), which hands the card a fresh
  // answer: posting times saved just above it, for one. Take it, or the card
  // keeps saying "Add posting times first." The owner's unsaved ticks live in
  // their own state below and stay as they are.
  const [drawnFrom, setDrawnFrom] = useState(initial);
  if (initial !== drawnFrom) {
    setDrawnFrom(initial);
    setAnswer(initial);
  }
  const [platforms, setPlatforms] = useState<Platform[]>(initial.platforms);
  const [includeChildren, setIncludeChildren] = useState(initial.includeChildren);
  const [saving, setSaving] = useState(false);
  const [filling, setFilling] = useState(false);
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  const zone = useSyncExternalStore(noSubscription, browserZone, () => null);

  const save = async (enabled: boolean) => {
    const browser = browserZone();
    setSaving(true);
    setNote(null);
    const result = await saveAutoFill(workspaceId, autoFillSaveBody(answer, { enabled, platforms, includeChildren }, browser));
    setSaving(false);
    if (!result.ok) {
      setNote({ ok: false, text: result.error });
      return;
    }
    setAnswer(result.answer);
    setPlatforms(result.answer.platforms);
    setIncludeChildren(result.answer.includeChildren);
    setNote({ ok: true, text: "Saved." });
  };

  const fillNow = async () => {
    setFilling(true);
    setNote(null);
    setNote(await fillNowRequest(workspaceId));
    setFilling(false);
  };

  const togglePlatform = (platform: Platform) =>
    setPlatforms((current) => (current.includes(platform) ? current.filter((p) => p !== platform) : [...current, platform]));

  const unsaved = isOwner && autoFillUnsaved(answer, { platforms, includeChildren });
  // Same guard as the posting times: unsaved edits ask before a leave or a full load.
  useLeaveWarning(unsaved ? "all" : "none", SETTINGS_LEAVE_MESSAGE);

  const lastLine = lastFillLine(answer.lastRun);
  // A workspace whose plan lacks auto-fill can still switch it off, never on.
  const cannotTurnOn = Boolean(answer.pausedByPlan) && !answer.enabled;

  return (
    <Card className="p-6">
      <div className="flex flex-col gap-4">
        <p className="text-sm text-muted-foreground">
          Every Thursday, Vibe Socials picks the best new photos and videos, writes their captions and schedules them into
          next week&apos;s posting times. Photos of the same session can go out together in one post.
        </p>

        <div className="flex flex-wrap items-center gap-3">
          {isOwner ? (
            <button
              type="button"
              role="switch"
              aria-checked={answer.enabled}
              aria-label="Weekly auto-fill"
              disabled={saving || cannotTurnOn}
              onClick={() => void save(!answer.enabled)}
              className={`inline-flex min-w-16 items-center justify-center rounded-full border px-4 py-1 text-sm font-medium disabled:opacity-60 ${
                answer.enabled ? "border-primary bg-primary text-primary-foreground" : "border-border bg-background text-foreground"
              }`}
            >
              {answer.enabled ? "On" : "Off"}
            </button>
          ) : (
            <span className="text-sm font-medium text-foreground">{answer.enabled ? "On" : "Off"}</span>
          )}
        </div>

        {answer.pausedByPlan ? <p className="text-sm text-muted-foreground">{PLAN_FEATURE_MESSAGES.autoFill}</p> : null}
        {answer.stoppedBecauseOwnerLeft ? <p className="text-sm text-foreground">{AUTO_FILL_OWNER_LEFT_SENTENCE}</p> : null}
        {lastLine ? <p className="text-sm text-muted-foreground">{lastLine}</p> : null}

        <Row label="Posting times">
          {answer.postingTimes > 0 ? (
            <>
              {answer.postingTimes} a week{" "}
              <a href="#posting-times" className="font-medium text-primary underline-offset-4 hover:underline">
                Change
              </a>
            </>
          ) : (
            <>
              Add posting times first.{" "}
              <a href="#posting-times" className="font-medium text-primary underline-offset-4 hover:underline">
                Change
              </a>
            </>
          )}
        </Row>

        <Row label="Time zone">{timeZoneLine(answer.timeZone, zone)}</Row>

        <Row label="Posts go to">
          <div className="flex flex-col gap-1.5">
            {AUTO_FILL_OFFERED_PLATFORMS.map((platform) => (
              <label key={platform} className="flex items-center gap-2">
                <input
                  type="checkbox"
                  value={platform}
                  checked={platforms.includes(platform)}
                  disabled={!isOwner || saving}
                  onChange={() => togglePlatform(platform)}
                />
                <span>
                  {platformLabel(platform)}
                  {platformHint(answer, platform)}
                </span>
              </label>
            ))}
            <p className="mt-1 text-muted-foreground">
              TikTok is not offered: TikTok asks you to choose each post&apos;s settings yourself.
            </p>
          </div>
        </Row>

        <Row label="Children">
          <div className="flex flex-col gap-1.5" role="radiogroup" aria-label="Children">
            <label className="flex items-center gap-2">
              <input
                type="radio"
                name="auto-fill-children"
                value="leave"
                checked={!includeChildren}
                disabled={!isOwner || saving}
                onChange={() => setIncludeChildren(false)}
              />
              <span>Leave out photos and videos that may show a child</span>
            </label>
            <label className="flex items-center gap-2">
              <input
                type="radio"
                name="auto-fill-children"
                value="include"
                checked={includeChildren}
                disabled={!isOwner || saving}
                onChange={() => setIncludeChildren(true)}
              />
              <span>Include them: we have the parents&apos; consent to post them</span>
            </label>
          </div>
        </Row>

        <Row label="Uses">
          Photos and videos added in the last {AUTO_FILL_POOL_DAYS} days that have not been posted.
        </Row>

        {isOwner ? (
          <div className="flex flex-wrap gap-2">
            <Button type="button" size="sm" onClick={() => void save(answer.enabled)} loading={saving}>
              Save
            </Button>
            {answer.enabled && !answer.stoppedBecauseOwnerLeft ? (
              <Button type="button" variant="outline" size="sm" onClick={() => void fillNow()} loading={filling} disabled={unsaved}>
                Fill the next 7 days now
              </Button>
            ) : null}
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">Only an owner can change weekly auto-fill.</p>
        )}

        {isOwner && unsaved && answer.enabled && !answer.stoppedBecauseOwnerLeft ? (
          <p className="text-sm text-muted-foreground">{AUTO_FILL_SAVE_FIRST_SENTENCE}</p>
        ) : null}

        <p role="status" className={note && !note.ok ? "text-sm text-destructive" : "text-sm text-muted-foreground"}>
          {note?.text ?? ""}
        </p>
      </div>
    </Card>
  );
}
