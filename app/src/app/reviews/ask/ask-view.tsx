"use client";

import { useEffect, useRef, useState, useSyncExternalStore, type MouseEvent, type ReactNode } from "react";

import type { NewReviewCountAnswer } from "@/app/api/reviews/new-count/route";
import { ExternalLink } from "@/components/external-link";
import { SignInAgainLink } from "@/components/gbp-sign-in-link";
import { LocalDay } from "@/components/reports/local-day";
import { locationLabels } from "@/components/reviews/location-labels";
import {
  forgetAskLocation,
  readOnlyAskLocation,
  readRememberedAskLocation,
  rememberAskLocation,
  rememberWholeAskList,
} from "@/components/reviews/remembered-location";
import type { Location } from "@/components/reviews/types";
import { isWorkspaceChanged, workspaceChangedText } from "@/components/reviews/workspace-changed";
import { WorkspaceChangedNotice } from "@/components/reviews/workspace-changed-notice";
import { Button } from "@/components/ui/button";
import { buttonVariants } from "@/components/ui/buttonVariants";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { useToast } from "@/components/ui/toast";
import { businessNameOf } from "@/lib/businessFacts";
import { gbpSignInUrl } from "@/lib/gbpSignIn";
import { APP_PAGE_CLASS } from "@/lib/pageLayout";
import {
  FIRST_NAME_EMPTY,
  askState,
  askedInLast30Days,
  askedLine,
  cleanFirstName,
  daysAgoText,
  newReviewsLine,
  reviewAskMessage,
  reviewReminderMessage,
  smsHref,
  whatsappHref,
  type ReviewAskView,
} from "@/lib/reviewAsk";
import { withWorkspaceId } from "@/lib/workspaceChanged";

import { reviewLinkStateFrom, type ReviewLinkState } from "../review-link-panel";
import { addAsk, askListFor, markAsk, removeAsk, type ListedAsk } from "./ask-list";
import { askLocations, chosenLocation, type ListedLocation, type SavedLocation } from "./ask-location";

const COUNT_FAILED = "Couldn't count your new Google reviews just now.";
const DOUBLE_PRESS_MS = 500;

/** The owner's list of locations; a member's page has none to choose from. */
type LocationsState =
  | { state: "loading" }
  | { state: "failed"; signIn: boolean }
  /**
   * `missing`: what to say when Google sent only a part of the list; null when it is whole.
   * `pickGone`: the list shows that the location picked on an earlier visit isn't offered any more.
   */
  | { state: "read"; offered: Location[]; missing: string | null; pickGone: boolean };

const LIST_NOT_WHOLE = "Google didn't send all your locations. Reload this page in a minute to see them all.";
const SAVED_SINCE = "A location was chosen in Settings meanwhile. Reload this page.";

/** The key of the saved location's link while none is saved: the answer is the reason. */
const NONE_SAVED = "";

const noSubscribe = () => () => {};

/** What this browser keeps from earlier visits: the location picked, and the only one there was. */
interface Kept {
  pick: string | null;
  only: string | null;
}
const NOTHING_KEPT: Kept = { pick: null, only: null };

/** Read once, when the page opens: a choice made in another tab must not move this one. */
function keptReader(workspaceId: string, isMember: boolean): () => Kept {
  let kept: Kept | null = isMember ? NOTHING_KEPT : null;
  return () => (kept ??= { pick: readRememberedAskLocation(workspaceId), only: readOnlyAskLocation(workspaceId) });
}

type CountState = { state: "loading" } | { state: "failed" } | NewReviewCountAnswer;

const STATE_WORD = { asked: null, remind: null, reminded: "reminded", closed: "no need" } as const;

/** For screen readers: which customer. Not an aria-label, which error reports record with a press. */
function HiddenWords({ children }: { children: ReactNode }) {
  return <span className="sr-only">{children}</span>;
}

export function AskView({
  workspaceId,
  isMember,
  businessName,
  savedLocation,
  asks: loadedAsks,
  askedLast30Days,
  loadedAt,
}: {
  workspaceId: string;
  isMember: boolean;
  /** The workspace's own; null while it has the name sign-up gave it, and the location's title is used. */
  businessName: string | null;
  savedLocation: SavedLocation | null;
  /** Newest first: the last 90 days, at most 100, and everyone due a reminder. */
  asks: ReviewAskView[];
  /** Of the whole list, which can be longer than `asks`. */
  askedLast30Days: number;
  /** The server's time of the read: the days are counted from it, so both renders agree. */
  loadedAt: string;
}) {
  const toast = useToast();
  const headingRef = useRef<HTMLHeadingElement>(null);
  const [list] = useState(() => askListFor(`${workspaceId} ${loadedAt}`, loadedAsks));
  const { asks, problems, workspaceChanged } = useSyncExternalStore(list.subscribe, list.get, list.get);
  const [typed, setTyped] = useState("");
  /** The locations' links by their id, each asked for once. */
  const [links, setLinks] = useState<Record<string, ReviewLinkState>>({});
  const linksAsked = useRef(new Set<string>());
  const [locations, setLocations] = useState<LocationsState>(
    isMember ? { state: "read", offered: [], missing: null, pickGone: false } : { state: "loading" },
  );
  const [picked, setPicked] = useState<string | null>(null);
  const [readKept] = useState(() => keptReader(workspaceId, isMember));
  const kept = useSyncExternalStore(noSubscribe, readKept, () => NOTHING_KEPT);
  /** The shared sentence, once a request was refused for a page of another workspace. */
  const [refused, setRefused] = useState<string | null>(null);
  const [count, setCount] = useState<CountState>({ state: "loading" });

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const response = await fetch(withWorkspaceId("/api/reviews/new-count", workspaceId));
        const body = await response.json();
        if (cancelled) return;
        if (isWorkspaceChanged(body)) setRefused(workspaceChangedText(body));
        setCount(response.ok ? (body as NewReviewCountAnswer) : { state: "failed" });
      } catch {
        if (!cancelled) setCount({ state: "failed" });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [workspaceId]);

  const savedId = savedLocation?.id ?? null;
  const savedTitle = savedLocation?.title ?? null;
  useEffect(() => {
    if (isMember) return;
    let cancelled = false;
    (async () => {
      let next: LocationsState = { state: "failed", signIn: false };
      try {
        const response = await fetch(withWorkspaceId("/api/reviews/locations", workspaceId));
        const body = await response.json().catch(() => null);
        if (cancelled) return;
        if (isWorkspaceChanged(body)) setRefused(workspaceChangedText(body));
        if (response.ok && Array.isArray(body?.locations)) {
          const sent = body.locations as ListedLocation[];
          const saved = savedId ? { id: savedId, title: savedTitle } : null;
          const offered = askLocations(sent, saved);
          const whole = body.complete !== false;
          const missing = whole ? null : typeof body.notice === "string" ? body.notice : LIST_NOT_WHOLE;
          const { pick } = readKept();
          const has = (locations: { name: string }[]) => locations.some((location) => location.name === pick);
          // A part of the list shows it too, when the pick is in it but no longer ticked in Settings.
          const pickGone = pick !== null && !has(offered) && (whole || has(sent));
          if (pickGone) forgetAskLocation(workspaceId, pick);
          if (whole) rememberWholeAskList(workspaceId, offered.map((location) => location.name));
          next = { state: "read", offered, missing, pickGone };
        } else {
          next = { state: "failed", signIn: body?.signIn === true };
        }
      } catch {
        // No answer: as a failed list.
      }
      if (!cancelled) setLocations(next);
    })();
    return () => {
      cancelled = true;
    };
  }, [workspaceId, isMember, savedId, savedTitle, readKept]);

  const now = Date.parse(loadedAt);
  const changedMessage = workspaceChanged ?? refused;
  const pick = picked ?? kept.pick;
  const linkTitle = (key: string) => {
    const state = links[key];
    return state?.status === "ready" ? (state.location?.title ?? null) : null;
  };
  const listed = locations.state === "read" ? locations.offered : [];
  const missing = locations.state === "read" ? locations.missing : null;
  const pickGone = locations.state === "read" && locations.pickGone;
  // Picked on an earlier visit, but not in a list on its way or cut short: offered all the same, by the name its link's answer gives.
  const unlisted =
    kept.pick !== null &&
    (locations.state === "loading" || (missing !== null && !pickGone)) &&
    !listed.some((location) => location.name === kept.pick)
      ? { name: kept.pick, title: (kept.pick === savedId ? savedTitle : null) ?? linkTitle(kept.pick) }
      : null;
  const offered: Location[] = unlisted
    ? [
        ...listed,
        {
          name: unlisted.name,
          locationName: "",
          title: unlisted.title ?? (links[unlisted.name] ? "The location you last chose" : "Loading your locations..."),
        },
      ]
    : listed;
  // Somebody who picked has several, so the row is there before the list and nothing moves down when it arrives.
  const choice = offered.length > 1 || (locations.state === "loading" && unlisted !== null);
  const chosen =
    offered.length > 0 ? chosenLocation(offered, savedId, pick) : locations.state === "read" ? savedId : (pick ?? savedId);
  // Only the list can say whether the saved one is the only one, unless it was so last time.
  const waiting = locations.state === "loading" && pick === null && (savedId === null || kept.only !== savedId);
  /** The form's link: null while a location is still to be chosen. */
  const formKey = chosen ?? (offered.length > 0 || waiting ? null : NONE_SAVED);
  const due = asks.filter((ask) => askState(ask, now) === "remind");
  const placeOf = (ask: ListedAsk) => ask.locationName ?? savedId ?? NONE_SAVED;

  const wanted = JSON.stringify([...new Set([formKey, ...due.map(placeOf)])].filter((key) => key !== null));
  useEffect(() => {
    for (const key of JSON.parse(wanted) as string[]) {
      if (linksAsked.current.has(key)) continue;
      linksAsked.current.add(key);
      void (async () => {
        // Named, the saved one too: Settings may have changed since the page was drawn.
        const named = key === NONE_SAVED ? "" : `?location=${encodeURIComponent(key)}`;
        let next = reviewLinkStateFrom(false, null);
        try {
          const response = await fetch(withWorkspaceId(`/api/reviews/link${named}`, workspaceId));
          next = reviewLinkStateFrom(response.ok, await response.json().catch(() => null));
        } catch {
          // No answer: the sentence for a link that didn't load.
        }
        if (next.status === "workspace_changed") setRefused(next.message);
        // This page can't say which location that link is for.
        if (key === NONE_SAVED && next.status === "ready") next = { status: "none", reason: SAVED_SINCE };
        setLinks((known) => ({ ...known, [key]: next }));
      })();
    }
  }, [wanted, workspaceId]);

  const urlOf = (key: string | null) => {
    const state = key === null ? undefined : links[key];
    return changedMessage === null && state?.status === "ready" ? state.url : null;
  };
  /** As customers know the business, for a message about this location; null when it isn't known. */
  const businessAt = (key: string) =>
    businessName ??
    businessNameOf(key === savedId ? savedTitle : null) ??
    businessNameOf(linkTitle(key)) ??
    businessNameOf(offered.find((location) => location.name === key)?.locationName ?? null);
  const labels = locationLabels(offered);
  /** As this page names the location; null when it isn't known. */
  const placeName = (key: string) =>
    (key === unlisted?.name && unlisted.title === null ? null : labels.get(key)) ?? (key === savedId ? savedTitle : null) ?? linkTitle(key);

  const linkState = formKey === null || waiting ? undefined : links[formKey];
  const link = waiting ? null : urlOf(formKey);
  const name = cleanFirstName(typed);
  const nameProblem = !name.ok && name.error !== FIRST_NAME_EMPTY ? name.error : null;
  const message = link
    ? reviewAskMessage({ firstName: name.ok ? name.name : "[first name]", businessName: businessAt(formKey ?? NONE_SAVED), link })
    : null;
  const ready = name.ok && link !== null && message !== null ? { firstName: name.name, message, link } : null;
  // The loaded rows can be fewer than the count: the rest never change here.
  const asked = askedLast30Days - askedInLast30Days(loadedAsks, now) + askedInLast30Days(asks, now);
  const newReviews = count.state === "read" ? newReviewsLine(count.count, count.atLeast) : null;

  const signIn = <SignInAgainLink href={gbpSignInUrl(workspaceId)} />;
  const reasonSignIn = linkState?.status === "none" && linkState.signIn === true && !isMember;

  /** Which location, wherever the choice can't say it. */
  const locationLine = () => {
    const place = chosen === null ? null : placeName(chosen);
    if (isMember) return place ? `For ${place}, the location chosen in Settings.` : null;
    if (locations.state === "loading") return null;
    if (locations.state === "read") {
      // The only one, so no choice shows it: named when others are missing, and when the page has just moved to it.
      const only = place && !choice && (missing !== null || pickGone) ? `For ${place}.` : null;
      return [only, missing].filter(Boolean).join(" ") || null;
    }
    if (chosen === null) return `Couldn't load your locations. ${locations.signIn ? "Sign in to Google again." : "Reload this page to try again."}`;
    const named = place ?? (chosen === savedId ? "the location saved in Settings" : "the location you last chose");
    const step = locations.signIn ? "sign in to Google again" : "reload this page";
    return `Couldn't load your locations, so this is for ${named}. To choose another, ${step}.`;
  };
  const line = locationLine();

  const choose = (location: string) => {
    if (location === "") return;
    setPicked(location);
    rememberAskLocation(workspaceId, location);
  };

  /** The pressed control goes away with its press; the next Tab goes on from the heading. */
  const focusHeading = () => headingRef.current?.focus({ preventScroll: true });

  const saveAsk = (firstName: string) => {
    void addAsk(list, workspaceId, firstName, chosen);
    // Not in this tick: an emptied box takes the pressed link off the page before the browser follows it.
    setTimeout(() => {
      setTyped("");
      focusHeading();
    }, 0);
  };

  const copyMessage = async () => {
    if (!ready) return;
    try {
      await navigator.clipboard.writeText(ready.message);
    } catch {
      toast.error("Couldn't copy the message. Select it and copy it yourself.");
      return;
    }
    toast.success("Message copied.");
    saveAsk(ready.firstName);
  };

  // A row goes with its press and the next customer's takes its place, so the
  // second half of a double press would remove or remind them. The event's own
  // time: a busy page can handle the second press late.
  const lastRowPress = useRef(-Infinity);
  const pressRow = (event: MouseEvent, act: () => Promise<void>) => {
    const again = event.timeStamp - lastRowPress.current < DOUBLE_PRESS_MS;
    lastRowPress.current = event.timeStamp;
    if (again) {
      // The two message links would still open.
      event.preventDefault();
      return;
    }
    void act();
    setTimeout(focusHeading, 0);
  };
  const mark = (event: MouseEvent, ask: ListedAsk, action: "reminded" | "closed") =>
    pressRow(event, () => markAsk(list, workspaceId, ask, action));
  const remove = (event: MouseEvent, ask: ListedAsk) => pressRow(event, () => removeAsk(list, workspaceId, ask));

  return (
    <div className={APP_PAGE_CLASS}>
      <h1
        ref={headingRef}
        tabIndex={-1}
        className="mb-6 text-2xl font-bold tracking-tight text-foreground focus:outline-none"
      >
        Ask for a review
      </h1>
      <WorkspaceChangedNotice shown={changedMessage !== null} message={changedMessage ?? undefined} />

      {changedMessage !== null ? null : (
        <Card className="flex flex-col gap-4 p-6">
          {choice ? (
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="ask-location">Location</Label>
              <Select id="ask-location" value={chosen ?? ""} onChange={(event) => choose(event.target.value)}>
                {chosen === null ? <option value="">Choose a location</option> : null}
                {offered.map((location) => (
                  <option key={location.name} value={location.name}>
                    {labels.get(location.name)}
                  </option>
                ))}
              </Select>
            </div>
          ) : null}
          {line ? <p className="break-words text-sm text-muted-foreground">{line}</p> : null}
          {locations.state === "failed" && locations.signIn && !reasonSignIn ? <div>{signIn}</div> : null}
          {linkState?.status === "none" ? (
            <>
              <p className="text-sm text-muted-foreground">{linkState.reason}</p>
              {reasonSignIn ? <div>{signIn}</div> : null}
            </>
          ) : (
            <>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="ask-first-name">First name</Label>
                <Input
                  id="ask-first-name"
                  value={typed}
                  onChange={(event) => setTyped(event.target.value)}
                  autoComplete="off"
                  autoCapitalize="words"
                  aria-invalid={nameProblem !== null}
                  aria-describedby={nameProblem ? "ask-first-name-problem" : undefined}
                />
                {nameProblem ? (
                  <p id="ask-first-name-problem" role="alert" className="text-sm text-destructive">
                    {nameProblem}
                  </p>
                ) : null}
              </div>
              <div className="flex flex-wrap gap-2">
                {ready ? (
                  <>
                    <a
                      href={smsHref(ready.message, ready.link)}
                      onClick={() => saveAsk(ready.firstName)}
                      className={buttonVariants({ variant: "primary" })}
                    >
                      Text message
                    </a>
                    <ExternalLink
                      href={whatsappHref(ready.message)}
                      onClick={() => saveAsk(ready.firstName)}
                      className={buttonVariants({ variant: "outline", className: "gap-1" })}
                    >
                      WhatsApp
                    </ExternalLink>
                  </>
                ) : (
                  <>
                    <Button type="button" disabled>
                      Text message
                    </Button>
                    <Button type="button" variant="outline" disabled>
                      WhatsApp
                    </Button>
                  </>
                )}
                <Button type="button" variant="outline" disabled={!ready} onClick={copyMessage}>
                  Copy message
                </Button>
              </div>
              <p className="text-sm text-muted-foreground">
                Your own Messages or WhatsApp opens with the message ready. You choose the customer and press send.
              </p>
              {message ? (
                <p className="break-words rounded-[var(--radius)] border border-border bg-muted/50 p-3 text-sm text-foreground">
                  {message}
                </p>
              ) : formKey === null && !waiting ? null : (
                <Skeleton className="h-20 w-full" aria-hidden />
              )}
            </>
          )}
        </Card>
      )}

      <div role="status" className="mt-4 flex flex-col gap-1 text-sm text-destructive empty:mt-0 empty:sr-only">
        {problems.map((problem, index) => (
          <p key={index}>{problem.text}</p>
        ))}
      </div>

      {due.length > 0 ? (
        <section className="mt-8">
          <h2 className="text-base font-semibold text-foreground">Remind once</h2>
          <ul className="mt-3 flex flex-col gap-3">
            {due.map((ask) => {
              const key = placeOf(ask);
              const askLink = urlOf(key);
              const reminder = askLink
                ? reviewReminderMessage({ firstName: ask.firstName, businessName: businessAt(key), link: askLink })
                : null;
              const place = choice || key !== (savedId ?? NONE_SAVED) ? placeName(key) : null;
              const state = links[key];
              return (
                <li key={ask.id}>
                  <Card className="flex flex-col gap-3 p-4">
                    <p className="min-w-0 break-words text-sm text-foreground">
                      <span className="font-medium">{ask.firstName}</span>{" "}
                      <span className="text-muted-foreground">
                        {daysAgoText(ask.askedAt, now)}
                        {place ? `, for ${place}` : null}
                      </span>
                    </p>
                    {/* The form above gives its own location's reason. */}
                    {state?.status === "none" && key !== formKey ? (
                      <p className="text-sm text-muted-foreground">{state.reason}</p>
                    ) : null}
                    <div className="flex flex-wrap gap-2">
                      {askLink && reminder ? (
                        <>
                          <a
                            href={smsHref(reminder, askLink)}
                            onClick={(event) => mark(event, ask, "reminded")}
                            className={buttonVariants({ variant: "outline", size: "sm" })}
                          >
                            Text message<HiddenWords> to {ask.firstName}</HiddenWords>
                          </a>
                          <ExternalLink
                            href={whatsappHref(reminder)}
                            onClick={(event) => mark(event, ask, "reminded")}
                            className={buttonVariants({ variant: "outline", size: "sm", className: "gap-1" })}
                          >
                            WhatsApp<HiddenWords> to {ask.firstName}</HiddenWords>
                          </ExternalLink>
                        </>
                      ) : null}
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={(event) => mark(event, ask, "closed")}
                      >
                        No need<HiddenWords> to remind {ask.firstName}</HiddenWords>
                      </Button>
                    </div>
                  </Card>
                </li>
              );
            })}
          </ul>
        </section>
      ) : null}

      <div className="mt-8 flex flex-col gap-1 text-sm text-foreground">
        <p>{askedLine(asked)}</p>
        {count.state === "loading" ? (
          <Skeleton className="h-5 w-64 max-w-full" aria-hidden />
        ) : count.state === "none" ? null : newReviews ? (
          <>
            <p>{newReviews}</p>
            <p className="text-muted-foreground">Vibe Socials can&apos;t tell who wrote them.</p>
          </>
        ) : (
          <p className="text-muted-foreground">{COUNT_FAILED}</p>
        )}
      </div>

      {asks.length > 0 ? (
        <section className="mt-8">
          <h2 className="text-base font-semibold text-foreground">Asked</h2>
          <ul className="mt-2 divide-y divide-border">
            {asks.map((ask) => {
              const word = STATE_WORD[askState(ask, now)];
              return (
                <li key={ask.id} className="flex items-center justify-between gap-3 py-2">
                  <p className="min-w-0 break-words text-sm text-foreground">
                    {ask.firstName}{" "}
                    <span className="text-muted-foreground">
                      <LocalDay iso={ask.askedAt} />
                      {word ? `, ${word}` : null}
                    </span>
                  </p>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={(event) => remove(event, ask)}
                  >
                    Remove<HiddenWords> {ask.firstName}</HiddenWords>
                  </Button>
                </li>
              );
            })}
          </ul>
        </section>
      ) : null}

      <p className="mt-8 text-sm text-muted-foreground">
        Google&apos;s rules: ask everyone the same way, happy or not, and never offer anything for a review.
      </p>
    </div>
  );
}
