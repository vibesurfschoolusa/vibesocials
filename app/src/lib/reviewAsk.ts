/**
 * "Ask for a review" (2026-12-28): the person's own Messages or WhatsApp sends
 * the text, so the app keeps a first name, three dates, which location and who
 * asked, nothing else.
 * Pure: the page, its routes and the dashboard's count all read these rules.
 */

import { countWord } from "./plural";
import { graphemeCount } from "./truncate";

const DAY_MS = 86_400_000;

export const REMIND_AFTER_DAYS = 3;
/** Later than this a reminder would puzzle the customer more than help. */
export const REMIND_WITHIN_DAYS = 30;
export const KEEP_DAYS = 90;
export const ASK_WINDOW_DAYS = 30;
export const FIRST_NAME_MAX = 40;
/** One character can carry any number of marks; 40 of the longest emoji still fit. */
const FIRST_NAME_MAX_UNITS = 600;

/** An entry as it leaves the server: never who asked. */
export interface ReviewAskView {
  id: string;
  firstName: string;
  askedAt: string;
  remindedAt: string | null;
  closedAt: string | null;
  /** Which Google location it was for; null means the one saved in Settings. */
  locationName: string | null;
}

export type FirstNameResult = { ok: true; name: string } | { ok: false; error: string };

export const FIRST_NAME_EMPTY = "Type a first name.";
const FIRST_NAME_TOO_LONG = `Keep it to a first name, at most ${FIRST_NAME_MAX} characters.`;
const FIRST_NAME_IS_CONTACT = "Type only a first name. Phone numbers and email addresses aren't kept.";

export function cleanFirstName(value: unknown): FirstNameResult {
  const name = (typeof value === "string" ? value : "")
    .replace(/\s/g, " ")
    // Half an emoji too: encodeURIComponent throws on one, and the database refuses it.
    .replace(/[\p{Cc}\p{Cs}]/gu, "")
    .replace(/ {2,}/g, " ")
    .trim();
  // Only invisible characters is no name either.
  if (!/[^\p{C}\p{Z}]/u.test(name)) return { ok: false, error: FIRST_NAME_EMPTY };
  if (name.length > FIRST_NAME_MAX_UNITS || graphemeCount(name) > FIRST_NAME_MAX) {
    return { ok: false, error: FIRST_NAME_TOO_LONG };
  }
  // NFKC reads raised, small and circled signs (⁴, ﹫, ①) as the plain ones.
  const plain = name.normalize("NFKC");
  if (plain.includes("@") || (plain.match(/\p{Nd}/gu)?.length ?? 0) >= 5) {
    return { ok: false, error: FIRST_NAME_IS_CONTACT };
  }
  return { ok: true, name };
}

interface MessageParts {
  firstName: string;
  /** Null when it isn't known (server/businessName.ts). */
  businessName: string | null;
  link: string;
}

export function reviewAskMessage({ firstName, businessName, link }: MessageParts): string {
  return `Hi ${firstName}, thank you for choosing ${businessName ?? "us"}! If you have a minute, a quick Google review helps us a lot: ${link}`;
}

export function reviewReminderMessage({ firstName, businessName, link }: MessageParts): string {
  const from = businessName ? ` from ${businessName}` : "";
  return `Hi ${firstName}, a quick reminder${from}: if you have a minute, a Google review would help us a lot. Thank you! ${link}`;
}

const inWords = (text: string) =>
  text
    .replace(/ ?& ?/g, " and ")
    .replace(/ ?%(?=[\p{L}\p{N}])/gu, " percent ")
    .replace(/ ?%/g, " percent");

/**
 * "?&body=" is the one form both iPhone and Android read: iPhone wants the "&", Android the "?".
 * Android's Messages decodes the address before it splits it at "&", so an "&" or "%" around `link` is written in words.
 */
export function smsHref(text: string, link: string): string {
  return `sms:?&body=${encodeURIComponent(text.split(link).map(inWords).join(link))}`;
}

export function whatsappHref(text: string): string {
  return `https://wa.me/?text=${encodeURIComponent(text)}`;
}

/** Due for the one reminder: asked after `after`, and at `until` or before. */
export function remindWindow(now: number): { after: Date; until: Date } {
  return { after: new Date(now - REMIND_WITHIN_DAYS * DAY_MS), until: new Date(now - REMIND_AFTER_DAYS * DAY_MS) };
}

interface AskDates {
  askedAt: Date | string;
  remindedAt: Date | string | null;
  closedAt: Date | string | null;
}

export type AskState = "asked" | "remind" | "reminded" | "closed";

export function askState(row: AskDates, now: number): AskState {
  if (row.remindedAt) return "reminded";
  if (row.closedAt) return "closed";
  const askedAt = new Date(row.askedAt).getTime();
  const { after, until } = remindWindow(now);
  return askedAt > after.getTime() && askedAt <= until.getTime() ? "remind" : "asked";
}

/** People asked after this moment are the page's "last 30 days". */
export function askWindowStart(now: number): Date {
  return new Date(now - ASK_WINDOW_DAYS * DAY_MS);
}

export function askedInLast30Days(rows: readonly Pick<AskDates, "askedAt">[], now: number): number {
  const start = askWindowStart(now).getTime();
  return rows.filter((row) => new Date(row.askedAt).getTime() > start).length;
}

export function askedLine(count: number): string {
  if (count === 0) return `You haven't asked anyone in the last ${ASK_WINDOW_DAYS} days.`;
  return `You asked ${count} ${countWord(count, "person", "people")} in the last ${ASK_WINDOW_DAYS} days.`;
}

/** Null when none were counted but Google may have more: "none" could be untrue. */
export function newReviewsLine(count: number, atLeast: boolean): string | null {
  const inTheSame = `in the same ${ASK_WINDOW_DAYS} days.`;
  if (count === 0) return atLeast ? null : `No new Google reviews ${inTheSame}`;
  if (atLeast) return `${count} or more new Google reviews ${inTheSame}`;
  return `${count} new Google ${countWord(count, "review", "reviews")} ${inTheSame}`;
}

/** Said only of people due a reminder, so always 3 days or more. */
export function daysAgoText(askedAt: string, now: number): string {
  return `asked ${Math.floor((now - Date.parse(askedAt)) / DAY_MS)} days ago`;
}
