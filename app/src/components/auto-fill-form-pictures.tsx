"use client";

import { useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { answerLostText } from "@/lib/answerLost";
import { fetchOrNoAnswer } from "@/lib/requestNoAnswer";
import type { PictureText } from "@/server/ai/picturePostWriter";

export const PICTURES_WORKING_SENTENCE = "Reading your website and writing examples. This takes up to a minute.";
const DRAWING_SENTENCE = "Drawing the examples in this color.";
const LOST_MESSAGE = answerLostText("no new examples came", "Try again.");
const EARLIER_COLOR_SENTENCE = "These pictures are still in the earlier color.";
const FAILED_MESSAGE = "Couldn't make the examples. Try again.";
/** Where Settings keeps the logo and the workspace's name. */
const TEAM_LINK = (
  <a href="#team" className="underline underline-offset-2">
    Team
  </a>
);
/** A color picker sends every color the pointer passes over; only the one it rests on is drawn. */
export const COLOR_REST_MS = 500;

interface Examples {
  /** The color they are drawn in. */
  color: string;
  pictures: (PictureText & { image: string })[];
  /** What the business hasn't given the app, so it isn't on them. Absent when its logo is. */
  missing?: "logo" | "logo_and_name";
}

/** The route's pictures, or the sentence to show instead. Without `texts` the AI writes new ones. */
async function requestExamples(
  workspaceId: string,
  color: string | null,
  texts?: PictureText[],
): Promise<Examples | { error: string }> {
  try {
    const response = await fetchOrNoAnswer("/api/auto-fill/picture-examples", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ workspaceId, color, texts }),
    });
    const body = (await response.json().catch(() => null)) as (Partial<Examples> & { error?: unknown }) | null;
    if (response.ok && typeof body?.color === "string" && Array.isArray(body.pictures)) {
      return { color: body.color, pictures: body.pictures, missing: body.missing };
    }
    return { error: typeof body?.error === "string" ? body.error : FAILED_MESSAGE };
  } catch {
    return { error: LOST_MESSAGE };
  }
}

/**
 * "When photos run out" in the weekly auto-fill card. The owner sees examples
 * before "Turn on" shows; the card itself saves, as it does its other choices.
 */
export function PicturePostsChoice({
  workspaceId,
  isOwner,
  on,
  color,
  hasLogo,
  canSeeExamples,
  cannotWorkYet,
  saving,
  onColor,
  onTurn,
}: {
  workspaceId: string;
  isOwner: boolean;
  on: boolean;
  /** The chosen color, saved or not; null for the logo's own. */
  color: string | null;
  hasLogo: boolean;
  /** Whether the plan has weekly auto-fill. */
  canSeeExamples: boolean;
  /** Why nothing would be posted as things stand, or null. */
  cannotWorkYet: string | null;
  saving: boolean;
  onColor: (color: string | null) => void;
  onTurn: (on: boolean) => void;
}) {
  // `asked` is the color asked for: null for the logo's own, as in `color`.
  const [examples, setExamples] = useState<(Examples & { asked: string | null }) | null>(null);
  const [working, setWorking] = useState<"writing" | "drawing" | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Each request's number: an answer to any but the newest changes nothing.
  const newest = useRef(0);
  const resting = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(
    () => () => {
      newest.current += 1;
      clearTimeout(resting.current);
    },
    [],
  );

  const show = async (inColor: string | null, texts?: PictureText[]) => {
    clearTimeout(resting.current);
    const mine = (newest.current += 1);
    setError(null);
    setWorking(texts ? "drawing" : "writing");
    const answer = await requestExamples(workspaceId, inColor, texts);
    if (newest.current !== mine) return;
    setWorking(null);
    if ("error" in answer) setError(answer.error);
    else setExamples({ ...answer, asked: inColor });
  };

  const shownTexts = (): PictureText[] =>
    (examples?.pictures ?? []).map(({ kind, words, detail, caption, look }) => ({ kind, words, detail, caption, look }));

  const choose = (next: string | null) => {
    onColor(next);
    if (!examples) return;
    // A drawing under way is in a color that is no longer chosen.
    newest.current += 1;
    clearTimeout(resting.current);
    setError(null);
    setWorking("drawing");
    const texts = shownTexts();
    resting.current = setTimeout(() => void show(next, texts), COLOR_REST_MS);
  };

  // A drawing that failed, or a color saved in another tab.
  const inEarlierColor = examples !== null && working === null && examples.asked !== color;
  const colorLocked = saving || working === "writing";
  return (
    <div className="flex flex-col gap-2">
      <p>
        Post a picture made by the app: a short tip, an answer customers often ask for, or a service, with your logo and
        color. At most two a week, and only in posting times your photos left empty. What it says about your business comes
        from your website and About your business.
      </p>
      <p className="text-muted-foreground">These don&apos;t go to Google, which asks for real photos.</p>
      {on || !isOwner ? <p className="font-medium">{on ? "On" : "Off"}</p> : null}
      {cannotWorkYet ? <p className="text-muted-foreground">{cannotWorkYet}</p> : null}

      {isOwner && (on || canSeeExamples) ? (
        <div className="flex flex-wrap gap-2">
          {on ? (
            <Button variant="outline" size="sm" disabled={saving} onClick={() => onTurn(false)}>
              Turn off
            </Button>
          ) : null}
          {canSeeExamples ? (
            <Button variant="outline" size="sm" loading={working === "writing"} onClick={() => void show(color)}>
              See examples
            </Button>
          ) : null}
        </div>
      ) : null}

      {error ? (
        <p role="alert" className="text-danger">
          {error}
        </p>
      ) : null}
      <p aria-live="polite" className="text-muted-foreground">
        {working === "writing" ? PICTURES_WORKING_SENTENCE : working === "drawing" ? DRAWING_SENTENCE : inEarlierColor ? EARLIER_COLOR_SENTENCE : ""}
      </p>
      {inEarlierColor ? (
        <div>
          <Button variant="outline" size="sm" onClick={() => void show(color, shownTexts())}>
            Draw them again
          </Button>
        </div>
      ) : null}

      {examples ? (
        <div className="flex flex-col gap-3">
          <ul className="grid gap-4 sm:grid-cols-3">
            {examples.pictures.map(({ image, words, detail, caption }) => (
              <li key={words} className="flex min-w-0 flex-col gap-2">
                {/* eslint-disable-next-line @next/next/no-img-element -- drawn for this answer, stored nowhere */}
                <img src={image} alt={[words, detail].filter(Boolean).join(" ")} width={1080} height={1350} className="h-auto w-full rounded-md border border-border" />
                <p className="text-muted-foreground">{caption}</p>
              </li>
            ))}
          </ul>
          {examples.missing ? (
            <p>
              {examples.missing === "logo" ? (
                <>Your logo isn&apos;t on them yet. Add it under {TEAM_LINK}, and it goes on every new picture.</>
              ) : (
                <>
                  Your logo and business name aren&apos;t on them yet. Under {TEAM_LINK}, add the logo and make your
                  business&apos;s name the workspace name.
                </>
              )}
            </p>
          ) : null}
          <div className="flex flex-wrap items-center gap-3">
            <label className="flex items-center gap-2">
              <span>Color</span>
              <input
                type="color"
                value={color ?? examples.color}
                disabled={colorLocked}
                onChange={(event) => choose(event.target.value)}
                className="h-8 w-12 rounded border border-input bg-background"
              />
            </label>
            {color !== null && hasLogo ? (
              <Button variant="outline" size="sm" disabled={colorLocked} onClick={() => choose(null)}>
                Use my logo&apos;s color
              </Button>
            ) : null}
            {on ? null : (
              <Button size="sm" disabled={saving || working !== null} onClick={() => onTurn(true)}>
                Turn on
              </Button>
            )}
          </div>
        </div>
      ) : null}
    </div>
  );
}
