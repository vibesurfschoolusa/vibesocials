"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { useToast } from "@/components/ui/toast";
import { answerLostText } from "@/lib/answerLost";
import { gbpSignInUrl } from "@/lib/gbpSignIn";
import { fetchOrNoAnswer } from "@/lib/requestNoAnswer";
import { withWorkspaceId } from "@/lib/workspaceChanged";
import { WAITING_LOCATIONS_MAX, watchedAmong } from "@/lib/needsYou";
import { useLeaveWarning } from "@/hooks/useLeaveWarning";
import { SETTINGS_LEAVE_MESSAGE } from "@/lib/leaveWarning";

import { SignInAgainLink } from "./gbp-sign-in-link";
import { isWorkspaceChanged, workspaceChangedText } from "./reviews/workspace-changed";
import { ReloadPageButton } from "./reviews/workspace-changed-notice";

interface Props {
  /** The workspace this page was rendered for; the route refuses any other (F3). */
  workspaceId: string;
  initialLocationName?: string | null;
  /** The saved location's name, from Google's list (null for a pasted store code). */
  initialLocationTitle?: string | null;
}

interface RemoteLocation {
  resourceName: string;
  title: string | null;
  storeCode: string | null;
  address: string | null;
  accountName: string | null;
}

/** What the form says when something didn't work (R5 new-customer L8, pages L8). */
export const LOCATION_MESSAGES = {
  // R25 (KK1): the route words an empty list itself (its `notice`); this is only
  // for an answer without one, and names no control.
  noLocations:
    "Google sent no locations for this Google account. Check in Google Business Profile that this account manages your listing.",
  saveFailed: "The location wasn't saved. Please try again in a minute.",
  // R28 NN2 (new-customer L2): the save may have reached the server.
  saveLost: answerLostText("the location may have been saved", "Reload this page to see which location is saved."),
  loadFailed: "Google didn't send the list of locations. Please press Fetch locations from Google again in a minute.",
  loadOffline:
    "We couldn't reach Vibe Socials, so the locations weren't loaded. Check your internet connection and try again.",
} as const;

/** A refused save without the route's sentence: an unreadable 5xx may come after the save. */
export function locationSaveFallback(status: number): string {
  return status >= 500 ? LOCATION_MESSAGES.saveLost : LOCATION_MESSAGES.saveFailed;
}

/**
 * The code both location routes send when the Google grant is dead (gbpLocations.ts,
 * GBP_RECONNECT_CODE). This file is client code, so it is repeated here; a test
 * keeps the two equal.
 */
export const LOCATION_RECONNECT_CODE = "RECONNECT_REQUIRED";

/**
 * What a failed answer shows: the route's own text, else `fallback`. `reconnect`
 * (R24 platform-clients L1) means the card should refresh so its server-rendered
 * Reconnect state shows without a manual reload. `reload` (R27): the route
 * refused a page drawn for another workspace (409 WORKSPACE_CHANGED); the
 * sentence names the Reload control the status line then shows.
 */
export function locationFailure(
  data: { error?: string; code?: string; signIn?: unknown } | null,
  fallback: string,
  workspaceId: string,
): { message: string; reconnect: boolean; signInUrl: string | null; reload?: true } {
  if (isWorkspaceChanged(data)) {
    return { message: workspaceChangedText(data), reconnect: false, signInUrl: null, reload: true };
  }
  const reconnect = data?.code === LOCATION_RECONNECT_CODE;
  return {
    message: data?.error ?? fallback,
    reconnect,
    // JJ3 lead review: the route only says to sign in again; the link names the
    // workspace this form was drawn for (lib/gbpSignIn.ts), never one from the answer.
    // R25: a reconnect answer refreshes the card to its own Reconnect button (the
    // same URL), so the form adds no second control for that step.
    signInUrl: data?.signIn === true && !reconnect ? gbpSignInUrl(workspaceId) : null,
  };
}

/** A sentence in the form's status region, with the in-place sign-in link when it is the step. */
export interface PickerStatus {
  message: string;
  signInUrl: string | null;
  /** R27: the page was drawn for another workspace; the line offers Reload. */
  reload?: true;
}

/**
 * What a loaded list says (JJ3 lead review): the route's `notice` (accounts
 * whose locations could not be read, or, R25 KK1, an empty list), else, for an
 * empty list, the form's fallback; null when there is nothing to say. The
 * in-place sign-in shows when the 200 answer says `signIn: true`, built from
 * this form's workspace, never from the answer.
 */
export function locationsLoadedStatus(
  count: number,
  data: { notice?: unknown; signIn?: unknown } | null,
  workspaceId: string,
): PickerStatus | null {
  const notice = typeof data?.notice === "string" && data.notice ? data.notice : null;
  const message = notice ?? (count === 0 ? LOCATION_MESSAGES.noLocations : null);
  if (!message) return null;
  return { message, signInUrl: data?.signIn === true ? gbpSignInUrl(workspaceId) : null };
}

/** LL2 lead review: said by the dropdown while a save runs, so a change that springs back has a reason. */
export const PICK_SAVING_STATUS = "Saving…";

/**
 * The one sentence of the dropdown's status region: Saving… while a pick's save
 * runs, then a pick's failure, else nothing. An Advanced save says Saving… on
 * its own button, so nothing here (the dropdown may not even be shown).
 */
export function pickStatusText(savingFrom: SavePlace | null, failure: PickerStatus | null): string {
  if (savingFrom === "pick") return PICK_SAVING_STATUS;
  if (savingFrom === "field") return "";
  return failure?.message ?? "";
}

/**
 * R27 new-customer L5: the Advanced button spins and says Saving… only for its
 * own save; while a pick saves it is aria-disabled (it keeps focus).
 */
export function fieldSaveButton(savingFrom: SavePlace | null): { loading: boolean; label: string; ariaDisabled: boolean } {
  const own = savingFrom === "field";
  return { loading: own, label: own ? "Saving…" : "Save location", ariaDisabled: savingFrom !== null };
}

/** Lead review: which control a save came from, so its failure shows by that control. */
export type SavePlace = "pick" | "field";

export interface SaveFailure {
  from: SavePlace;
  status: PickerStatus;
}

export function saveFailureAt(failure: SaveFailure | null, place: SavePlace): PickerStatus | null {
  return failure?.from === place ? failure.status : null;
}

/**
 * What the dropdown shows once a save ends. R96-K 2: choosing only selects and
 * Save location saves, so a pick stays chosen after a failed save and Save
 * location can be pressed again. A save from the Advanced field leaves the
 * dropdown on its placeholder (R26 new-customer L1).
 */
export function pickAfterSave(name: string, from: SavePlace): string {
  return from === "pick" ? name : "";
}

/**
 * R96-K 2: the dropdown's Save location is available only for a choice that
 * differs from the saved location, and not while a save runs.
 */
export function pickSaveAvailable(picked: string, savedName: string | null, saving: boolean): boolean {
  return !saving && picked !== "" && picked !== savedName;
}

/**
 * R56 fix review: the business name the route saved, from Google's list (its
 * answer's connection.metadata.locationTitle). A save from the Advanced field
 * sends none, and this form mounts with no key, so router.refresh() keeps its
 * state: without this its line and toast named the resource name while
 * "Connected as" named the business. An answer with no readable title keeps
 * the title the form sent.
 */
export function titleAfterSave(data: unknown, sentTitle: string | null): string | null {
  const connection = (data as { connection?: { metadata?: { locationTitle?: unknown } } } | null)?.connection;
  const saved = connection?.metadata?.locationTitle;
  if (typeof saved === "string") return saved.trim() || null;
  if (saved === null) return null;
  return sentTitle;
}

/** The toast after a save, naming the business when there is a name. */
export function savedToastText(title: string | null): string {
  return title ? `Saved. Posts will go to ${title} on Google Maps.` : "Saved. Future posts will use this Maps location.";
}

/**
 * The line under "Maps business location": the saved location by its Google
 * name, else (R26 new-customer L1: an Advanced save has no name) by what was
 * saved, else the first step.
 */
export function savedLocationLine(title: string | null, name: string | null): string {
  if (title) return `Posting to ${title}. Press Fetch locations from Google to choose another.`;
  const saved = name?.trim();
  if (saved) return `Posting to the location you saved (${saved}). Press Fetch locations from Google to choose it by name.`;
  return "Press Fetch locations from Google and choose the one to post to.";
}

/** R25 pages L4: one sentence of the status region, which stays until the next fetch or save. */
export function PickerStatusLine({ status }: { status: PickerStatus }) {
  return (
    <div className="flex flex-col items-start gap-2">
      <p className="text-sm text-muted-foreground">{status.message}</p>
      {status.signInUrl ? <SignInAgainLink href={status.signInUrl} /> : null}
      {status.reload ? <ReloadPageButton /> : null}
    </div>
  );
}

/**
 * WA (30 Nov): the sentence for an empty "Watch reviews at". The route
 * (watched-locations/route.ts WATCH_NONE_MESSAGE) refuses with the same words;
 * this file is client code, so it is repeated here and a test keeps them equal.
 */
export const WATCH_NONE_TEXT =
  "Tick at least one location to watch for reviews. To stop counting a location's reviews, untick it and keep another ticked.";

/**
 * The listed locations ticked for a saved choice: the dashboard's own reader
 * (watchedAmong), so null, or a choice the login lists none of, ticks all.
 */
export function watchedTicked(listed: readonly string[], watched: readonly string[] | null): string[] {
  return watchedAmong(listed, watched);
}

export const WATCH_ALL_TEXT =
  "The dashboard counts the Google reviews waiting at all of your locations, and at new ones you add on Google later.";

/**
 * R73-T item 8: which locations count past the cap, in the readers' own order
 * (savedFirstWhenOver, shared by api/reviews/waiting and reviewAlerts).
 */
const WATCH_CAP_TEXT = `With more than ${WAITING_LOCATIONS_MAX} ticked, ${WAITING_LOCATIONS_MAX} are counted and emailed: the location your posts go to first, if it is ticked, then the others in the order Google lists them.`;

/** R72 RC5: what the choice drives besides the count; the caps are the readers' own (needsYou, reviewAlerts). */
export const WATCH_EFFECT_TEXT = `The same choice decides which locations get new-review emails: one email per location, on days it gets new reviews. ${WATCH_CAP_TEXT}`;

export const WATCH_SAVED_TEXT = `Saved. The dashboard counts waiting reviews, and new-review emails go out, for the ticked locations: one email per location on days it gets new reviews. ${WATCH_CAP_TEXT}`;

export const WATCH_CHOSEN_TEXT =
  "You've chosen which locations to watch. Press Fetch locations from Google to see or change them.";

/**
 * WA fix round 1: what is watched now, under the heading. `listed` is null
 * until Fetch has listed the locations, so only the saved count is known.
 */
export function watchSummaryText(listed: readonly string[] | null, saved: readonly string[] | null): string {
  if (!saved) return WATCH_ALL_TEXT;
  // The saved ones may no longer be listed, in which case the dashboard counts all of them.
  if (!listed) return WATCH_CHOSEN_TEXT;
  // A saved list naming none of the listed ones is read as all (watchedAmong), new ones included.
  if (!saved.some((name) => listed.includes(name))) return WATCH_ALL_TEXT;
  const watched = watchedAmong(listed, saved);
  // R72 RC4: a list that names every listed one is still a list; later locations are not in it.
  if (watched.length === listed.length) {
    const all = listed.length === 1 ? "your 1 location" : `all ${listed.length} of your locations`;
    return `Watching ${all}. Locations you add on Google later won't be watched until you tick them.`;
  }
  return `Watching ${watched.length} of your ${listed.length} ${listed.length === 1 ? "location" : "locations"}.`;
}

/** What Save sends, in listing order, or why it can't (nothing ticked). */
export function watchedToSave(
  listed: readonly string[],
  ticked: ReadonlySet<string>,
): { watchedLocations: string[] } | { error: string } {
  const watchedLocations = listed.filter((name) => ticked.has(name));
  return watchedLocations.length > 0 ? { watchedLocations } : { error: WATCH_NONE_TEXT };
}

const WATCH_LOAD_FAILED_TEXT =
  "Couldn't read which locations are watched for reviews. Press Fetch locations from Google again in a minute.";
const WATCH_SAVE_FAILED_TEXT = "The locations to watch weren't saved. Try again in a minute.";
// As the location save (saveLost): no answer, or an unreadable 5xx, may come after the save.
const WATCH_SAVE_LOST_TEXT = answerLostText(
  "the locations to watch may have been saved",
  "Reload this page and press Fetch locations from Google to see which are ticked.",
);
export const WATCH_FETCH_TEXT = "Press Fetch locations from Google to choose them.";

/**
 * The whole line under the heading: what is watched, what that drives, and
 * (only for the all-locations sentence, which doesn't say it) the first step.
 * R72 RC3: a chosen list already says to press Fetch.
 */
export function watchLineText(listed: readonly string[] | null, saved: readonly string[] | null): string {
  const summary = watchSummaryText(listed, saved);
  const fetchStep = !listed && !saved ? ` ${WATCH_FETCH_TEXT}` : "";
  return `${summary} ${WATCH_EFFECT_TEXT}${fetchStep}`;
}

/**
 * "Watch reviews at" (WA, 30 Nov): which of the login's locations the
 * dashboard's "Needs you" counts waiting reviews at. Shown with the location
 * picker, which only an owner gets (connections-section.tsx). The saved
 * choice is read at mount; the checkboxes appear once Fetch has listed the
 * locations.
 */
function WatchReviewsAt({
  workspaceId,
  locations,
  fetchCount,
}: {
  workspaceId: string;
  locations: RemoteLocation[] | null;
  /** How many times Fetch was pressed: each press reads the saved choice again (R72 RC2, R78-E). */
  fetchCount: number;
}) {
  const toast = useToast();
  const names = locations?.map((location) => location.resourceName) ?? [];
  // One string, so ticks changed for one list (one Fetch) don't carry over to another.
  const listKey = JSON.stringify(names);
  // The saved choice as last read from the database (no Google call): null is all.
  const [saved, setSaved] = useState<{ value: string[] | null } | null>(null);
  const [edited, setEdited] = useState<{ key: string; ticked: ReadonlySet<string> } | null>(null);
  const [status, setStatus] = useState<PickerStatus | null>(null);
  const [watchSaving, setWatchSaving] = useState(false);
  const ticked: ReadonlySet<string> | null =
    edited?.key === listKey ? edited.ticked : saved && names.length > 0 ? new Set(watchedTicked(names, saved.value)) : null;
  // R100-P: ticks that differ from the saved choice ask before a leave or a full load.
  const savedTicks = saved ? watchedTicked(names, saved.value) : [];
  const watchUnsaved =
    edited?.key === listKey &&
    saved !== null &&
    (edited.ticked.size !== savedTicks.length || savedTicks.some((name) => !edited.ticked.has(name)));
  useLeaveWarning(watchUnsaved ? "all" : "none", SETTINGS_LEAVE_MESSAGE);

  useEffect(() => {
    // R78-E: the mount's read, then one per Fetch press: the line tells the owner
    // to press Fetch to see the current choice, so a press always reads it.
    let cancelled = false;
    fetch(withWorkspaceId("/api/connections/google_business_profile/watched-locations", workspaceId))
      .then(async (response) => {
        const data = (await response.json().catch(() => null)) as
          | { watchedLocations?: unknown; error?: string; code?: string; signIn?: unknown }
          | null;
        if (cancelled) return;
        if (!response.ok) {
          const failed = locationFailure(data, WATCH_LOAD_FAILED_TEXT, workspaceId);
          setStatus({ message: failed.message, signInUrl: null, reload: failed.reload });
          return;
        }
        setStatus(null);
        setSaved({ value: Array.isArray(data?.watchedLocations) ? (data.watchedLocations as string[]) : null });
        // The ticks show the choice just read, not ones left from before it.
        setEdited(null);
      })
      .catch(() => {
        if (!cancelled) setStatus({ message: WATCH_LOAD_FAILED_TEXT, signInUrl: null });
      });
    return () => {
      cancelled = true;
    };
  }, [workspaceId, fetchCount]);

  function toggle(name: string) {
    const next = new Set(ticked ?? []);
    if (next.has(name)) next.delete(name);
    else next.add(name);
    setEdited({ key: listKey, ticked: next });
  }

  async function save() {
    if (watchSaving || !ticked || !saved) return;
    const next = watchedToSave(names, ticked);
    if ("error" in next) {
      setStatus({ message: next.error, signInUrl: null });
      return;
    }
    setWatchSaving(true);
    setStatus(null);
    try {
      const response = await fetchOrNoAnswer("/api/connections/google_business_profile/watched-locations", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        // R78-E: with the choice last read, so the route saves only over that choice.
        body: JSON.stringify({ watchedLocations: next.watchedLocations, baseWatchedLocations: saved.value, workspaceId }),
      });
      const data = (await response.json().catch(() => null)) as
        | { error?: string; code?: string; signIn?: unknown; watchedLocations?: unknown }
        | null;
      if (!response.ok) {
        const fallback = response.status >= 500 ? WATCH_SAVE_LOST_TEXT : WATCH_SAVE_FAILED_TEXT;
        const failed = locationFailure(data, fallback, workspaceId);
        setStatus({ message: failed.message, signInUrl: failed.signInUrl, reload: failed.reload });
      } else {
        // The route's answer: null when every location was ticked (all, new ones included).
        setSaved({ value: Array.isArray(data?.watchedLocations) ? (data.watchedLocations as string[]) : null });
        setEdited(null);
        toast.success(WATCH_SAVED_TEXT);
      }
    } catch {
      setStatus({ message: WATCH_SAVE_LOST_TEXT, signInUrl: null });
    } finally {
      setWatchSaving(false);
    }
  }

  const shown = locations && locations.length > 0 && ticked;
  return (
    <fieldset className="flex flex-col gap-2 border-t border-border pt-4">
      <legend className="text-sm font-medium text-foreground">Watch reviews at</legend>
      {saved ? (
        <p className="text-sm text-muted-foreground">
          {watchLineText(shown ? names : null, saved.value)}
        </p>
      ) : null}
      {shown ? (
        <>
          {locations.map((location) => (
            <label key={location.resourceName} className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={ticked.has(location.resourceName)}
                onChange={() => toggle(location.resourceName)}
              />
              <span className="min-w-0 max-w-full [overflow-wrap:anywhere]">
                {[location.title || location.resourceName, location.address].filter(Boolean).join(" · ")}
              </span>
            </label>
          ))}
          <div>
            <Button type="button" size="sm" variant="secondary" loading={watchSaving} onClick={save}>
              {watchSaving ? "Saving…" : "Save locations to watch"}
            </Button>
          </div>
        </>
      ) : null}
      <div id="gbp-watch-status" role="status" className="empty:sr-only">
        {status ? <PickerStatusLine status={status} /> : null}
      </div>
    </fieldset>
  );
}

export function GoogleBusinessLocationForm({ workspaceId, initialLocationName, initialLocationTitle }: Props) {
  const toast = useToast();
  const router = useRouter();
  const [locationName, setLocationName] = useState(initialLocationName ?? "");
  const [savedTitle, setSavedTitle] = useState(initialLocationTitle ?? null);
  const [savedName, setSavedName] = useState(initialLocationName ?? null);
  // R26 new-customer L1: the dropdown's value, controlled so a failed save can empty it.
  const [picked, setPicked] = useState("");
  // Which control's save is running (null: none), so "Saving…" shows only by that control.
  const [savingFrom, setSavingFrom] = useState<SavePlace | null>(null);
  const saving = savingFrom !== null;
  const [locations, setLocations] = useState<RemoteLocation[] | null>(null);
  const [loadingLocations, setLoadingLocations] = useState(false);
  const [fetchCount, setFetchCount] = useState(0);
  // R25 pages L4: the last fetch's failure and what the loaded list says, by
  // Fetch; the last save's failure, by the control that saved (lead review).
  // Each shows in a status region that stays, and only there (no toast), so a
  // screen reader hears it once. A save's success is still a toast.
  const [fetchFailure, setFetchFailure] = useState<PickerStatus | null>(null);
  const [listNote, setListNote] = useState<PickerStatus | null>(null);
  const [saveFailure, setSaveFailure] = useState<SaveFailure | null>(null);
  const pickFailure = saveFailureAt(saveFailure, "pick");
  const pickStatus = pickStatusText(savingFrom, pickFailure);
  const fieldFailure = saveFailureAt(saveFailure, "field");
  const fieldButton = fieldSaveButton(savingFrom);
  const canSavePick = pickSaveAvailable(picked, savedName, saving);
  // R100-P: a location chosen or typed but not saved asks before a leave or a
  // full load (Settings' saves refresh the page).
  const locationUnsaved =
    (picked !== "" && picked !== savedName) || locationName.trim() !== (savedName ?? "").trim();
  useLeaveWarning(locationUnsaved ? "all" : "none", SETTINGS_LEAVE_MESSAGE);

  // Saves a location: picked from Google's list (with its name, saved at once)
  // or typed in the Advanced field (no name). 2026-11-09 first-run check:
  // picking from the list only filled the Advanced field, so a new user's
  // choice was silently never saved.
  async function saveLocation(name: string, title: string | null, from: SavePlace) {
    setSavingFrom(from);
    setSaveFailure(null);

    try {
      const response = await fetchOrNoAnswer("/api/connections/google_business_profile/location", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ locationName: name, locationTitle: title, workspaceId }),
      });

      const data = (await response.json().catch(() => null)) as
        | { error?: string; code?: string; signIn?: unknown }
        | null;

      if (!response.ok) {
        const failed = locationFailure(data, locationSaveFallback(response.status), workspaceId);
        setSaveFailure({ from, status: { message: failed.message, signInUrl: failed.signInUrl, reload: failed.reload } });
        setPicked(pickAfterSave(name, from));
        setSavingFrom(null);
        if (failed.reconnect) router.refresh();
        return;
      }

      const savedAs = titleAfterSave(data, title);
      setSavedTitle(savedAs);
      setSavedName(name);
      setPicked(pickAfterSave(name, from));
      toast.success(savedToastText(savedAs));
      setSavingFrom(null);
      // Settings' "Connected as" label is server-rendered from the saved name.
      router.refresh();
    } catch {
      setSaveFailure({ from, status: { message: LOCATION_MESSAGES.saveLost, signInUrl: null } });
      setPicked(pickAfterSave(name, from));
      setSavingFrom(null);
    }
  }

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (saving) return;

    const trimmed = locationName.trim();
    if (!trimmed) {
      setSaveFailure({ from: "field", status: { message: "Enter a location resource name or store code.", signInUrl: null } });
      return;
    }
    await saveLocation(trimmed, null, "field");
  }

  async function handleFetchLocations() {
    setLoadingLocations(true);
    setFetchCount((count) => count + 1);
    setFetchFailure(null);
    setListNote(null);
    setSaveFailure(null);

    try {
      const response = await fetch(withWorkspaceId("/api/connections/google_business_profile/locations", workspaceId));
      const data = (await response.json().catch(() => null)) as
        | { locations?: RemoteLocation[]; error?: string; code?: string; notice?: string; signIn?: unknown }
        | null;

      if (!response.ok) {
        setLocations(null);
        const failed = locationFailure(data, LOCATION_MESSAGES.loadFailed, workspaceId);
        setFetchFailure({ message: failed.message, signInUrl: failed.signInUrl, reload: failed.reload });
        setLoadingLocations(false);
        if (failed.reconnect) router.refresh();
        return;
      }

      const list: RemoteLocation[] =
        data && Array.isArray(data.locations) ? data.locations : [];
      setLocations(list);
      setListNote(locationsLoadedStatus(list.length, data, workspaceId));
      setLoadingLocations(false);
    } catch {
      setLocations(null);
      setFetchFailure({ message: LOCATION_MESSAGES.loadOffline, signInUrl: null });
      setLoadingLocations(false);
    }
  }

  // R96-K 2: choosing only selects. Arrowing through a closed select fires a
  // change on each press (Windows Chrome and Edge), which saved every location
  // passed on the way; Save location saves.
  function handleSelectLocation(event: React.ChangeEvent<HTMLSelectElement>) {
    const value = event.target.value;
    // The dropdown stays focusable while a save runs (R26 pages L1); a change
    // then is ignored, and the controlled value stays on the one being saved.
    if (!value || saving) {
      return;
    }
    setPicked(value);
  }

  function handleSavePick() {
    if (!canSavePick) return;
    setLocationName(picked);
    const chosen = locations?.find((loc) => loc.resourceName === picked);
    void saveLocation(picked, chosen?.title ?? null, "pick");
  }

  return (
    <div className="flex flex-col gap-4">
      {/* Primary flow: pull the account's locations from Google and pick one. */}
      <div className="flex flex-col gap-2">
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
          <div className="min-w-0">
            <p className="text-sm font-medium text-foreground">Maps business location</p>
            <p className="text-sm text-muted-foreground">
              {savedLocationLine(savedTitle, savedName)}
            </p>
          </div>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={handleFetchLocations}
            loading={loadingLocations}
            className="shrink-0"
          >
            {loadingLocations ? "Loading…" : "Fetch locations from Google"}
          </Button>
        </div>
        {/* Live regions that stay on the page, so their sentences are announced when they appear.
            The access wording is the route's own (its `error`), never this form's. */}
        <div id="gbp-fetch-status" role="status" className="flex flex-col gap-3 empty:sr-only">
          {fetchFailure ? <PickerStatusLine status={fetchFailure} /> : null}
          {listNote ? <PickerStatusLine status={listNote} /> : null}
        </div>

        {locations && locations.length > 0 ? (
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="gbp-location-select">Choose a location</Label>
            <div className="flex flex-col gap-2 sm:flex-row">
              <Select
                id="gbp-location-select"
                aria-describedby="gbp-pick-status"
                value={picked}
                onChange={handleSelectLocation}
                aria-disabled={saving}
                className="aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
              >
                <option value="">Select a location</option>
                {locations.map((loc) => {
                  const parts: string[] = [];
                  if (loc.title) parts.push(loc.title);
                  if (loc.address) parts.push(loc.address);
                  if (loc.storeCode) parts.push(`Store code: ${loc.storeCode}`);
                  if (loc.accountName) parts.push(`Account: ${loc.accountName}`);
                  const label = parts.join(" · ");

                  return (
                    <option key={loc.resourceName} value={loc.resourceName}>
                      {label || loc.resourceName}
                    </option>
                  );
                })}
              </Select>
              {/* aria-disabled, not disabled: the button keeps focus after its own save. */}
              <Button
                type="button"
                size="sm"
                onClick={handleSavePick}
                loading={savingFrom === "pick"}
                // R96-K fix round 1: the Advanced field's button shows the same words.
                aria-label="Save location chosen in the list"
                aria-disabled={!canSavePick || undefined}
                aria-describedby="gbp-pick-status"
                className="shrink-0 aria-disabled:cursor-not-allowed aria-disabled:opacity-50 sm:w-auto"
              >
                Save location
              </Button>
            </div>
          </div>
        ) : null}
        {/* One live region by the dropdown, on the page from the first render; its
            one sentence changes (Saving…, the failure, or nothing), so a screen
            reader hears each change once. */}
        <div id="gbp-pick-status" role="status" className={pickStatus ? "flex flex-col items-start gap-2" : "sr-only"}>
          <p className="text-sm text-muted-foreground">{pickStatus}</p>
          {!saving && pickFailure?.signInUrl ? <SignInAgainLink href={pickFailure.signInUrl} /> : null}
          {!saving && pickFailure?.reload ? <ReloadPageButton /> : null}
        </div>
      </div>

      <WatchReviewsAt workspaceId={workspaceId} locations={locations} fetchCount={fetchCount} />

      {/* Secondary/advanced: paste a resource name or store code directly. */}
      <form onSubmit={handleSubmit} className="flex flex-col gap-1.5 border-t border-border pt-4">
        <Label htmlFor="gbp-location">Advanced: resource name or store code</Label>
        <div className="flex flex-col gap-2 sm:flex-row">
          <Input
            id="gbp-location"
            aria-describedby="gbp-save-status"
            name="locationName"
            className="font-mono text-base sm:text-xs"
            placeholder="accounts/{accountId}/locations/{locationId}, or a store code"
            value={locationName}
            onChange={(event) => setLocationName(event.target.value)}
          />
          <Button
            type="submit"
            size="sm"
            loading={fieldButton.loading}
            aria-disabled={fieldButton.ariaDisabled || undefined}
            aria-label={fieldButton.loading ? undefined : "Save location typed in the box"}
            className="shrink-0 sm:w-auto"
          >
            {fieldButton.label}
          </Button>
        </div>
        <div id="gbp-save-status" role="status" className="empty:sr-only">
          {fieldFailure ? <PickerStatusLine status={fieldFailure} /> : null}
        </div>
        <p className="text-xs text-muted-foreground">
          Choose a location above, then press Save location beside it. You can also paste a
          resource name or store code here and save it.
        </p>
      </form>
    </div>
  );
}
