"use client";

import { useEffect, useRef, useState, useSyncExternalStore, type MouseEvent, type ReactNode } from "react";

import type { NewReviewCountAnswer } from "@/app/api/reviews/new-count/route";
import { ExternalLink } from "@/components/external-link";
import { SignInAgainLink } from "@/components/gbp-sign-in-link";
import { LocalDay } from "@/components/reports/local-day";
import { WorkspaceChangedNotice } from "@/components/reviews/workspace-changed-notice";
import { Button } from "@/components/ui/button";
import { buttonVariants } from "@/components/ui/buttonVariants";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { useToast } from "@/components/ui/toast";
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

const COUNT_FAILED = "Couldn't count your new Google reviews just now.";
const DOUBLE_PRESS_MS = 500;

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
  asks: loadedAsks,
  askedLast30Days,
  loadedAt,
}: {
  workspaceId: string;
  isMember: boolean;
  /** Null when it isn't known. */
  businessName: string | null;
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
  const [linkState, setLinkState] = useState<ReviewLinkState>({ status: "loading" });
  const [count, setCount] = useState<CountState>({ state: "loading" });

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const response = await fetch(withWorkspaceId("/api/reviews/link", workspaceId));
        const body = await response.json().catch(() => null);
        if (!cancelled) setLinkState(reviewLinkStateFrom(response.ok, body));
      } catch {
        if (!cancelled) setLinkState(reviewLinkStateFrom(false, null));
      }
    })();
    (async () => {
      try {
        const response = await fetch(withWorkspaceId("/api/reviews/new-count", workspaceId));
        const body = (await response.json()) as NewReviewCountAnswer;
        if (!cancelled) setCount(response.ok ? body : { state: "failed" });
      } catch {
        if (!cancelled) setCount({ state: "failed" });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [workspaceId]);

  const now = Date.parse(loadedAt);
  const changedMessage = workspaceChanged ?? (linkState.status === "workspace_changed" ? linkState.message : null);
  const link = changedMessage === null && linkState.status === "ready" ? linkState.url : null;
  const name = cleanFirstName(typed);
  const nameProblem = !name.ok && name.error !== FIRST_NAME_EMPTY ? name.error : null;
  const message = link
    ? reviewAskMessage({ firstName: name.ok ? name.name : "[first name]", businessName, link })
    : null;
  const ready = name.ok && link !== null && message !== null ? { firstName: name.name, message, link } : null;
  const due = asks.filter((ask) => askState(ask, now) === "remind");
  // The loaded rows can be fewer than the count: the rest never change here.
  const asked = askedLast30Days - askedInLast30Days(loadedAsks, now) + askedInLast30Days(asks, now);
  const newReviews = count.state === "read" ? newReviewsLine(count.count, count.atLeast) : null;

  /** The pressed control goes away with its press; the next Tab goes on from the heading. */
  const focusHeading = () => headingRef.current?.focus({ preventScroll: true });

  const saveAsk = (firstName: string) => {
    void addAsk(list, workspaceId, firstName);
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

      {changedMessage !== null ? null : linkState.status === "none" ? (
        <Card className="p-6">
          <p className="text-sm text-muted-foreground">{linkState.reason}</p>
          {linkState.signIn && !isMember ? (
            <div className="mt-3">
              <SignInAgainLink href={gbpSignInUrl(workspaceId)} />
            </div>
          ) : null}
        </Card>
      ) : (
        <Card className="flex flex-col gap-4 p-6">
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
          ) : (
            <Skeleton className="h-20 w-full" aria-hidden />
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
              const reminder = link ? reviewReminderMessage({ firstName: ask.firstName, businessName, link }) : null;
              return (
                <li key={ask.id}>
                  <Card className="flex flex-col gap-3 p-4">
                    <p className="min-w-0 break-words text-sm text-foreground">
                      <span className="font-medium">{ask.firstName}</span>{" "}
                      <span className="text-muted-foreground">{daysAgoText(ask.askedAt, now)}</span>
                    </p>
                    <div className="flex flex-wrap gap-2">
                      {link && reminder ? (
                        <>
                          <a
                            href={smsHref(reminder, link)}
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
