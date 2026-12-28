/**
 * Weekly auto-fill rules: which platforms may be filled, the owner's local
 * week, and which posting times are free. Pure logic on Intl only, with no
 * server-only imports, so the background run, the routes and the Settings
 * card can all import it.
 */
import type { Platform } from "@prisma/client";
import { SLOT_LEAD_MS, SLOT_TAKEN_WITHIN_MS, type PostingSlot } from "./postingSlots";

export const AUTO_FILL_OFFERED_PLATFORMS: readonly Platform[] = [
  "instagram",
  "facebook_page",
  "google_business_profile",
  "youtube",
  "x",
  "linkedin",
  "pinterest",
];

export const AUTO_FILL_DEFAULT_PLATFORMS: readonly Platform[] = [
  "instagram",
  "facebook_page",
  "google_business_profile",
  "youtube",
];

/**
 * Where a picture the app made may go. Never Google: its rules for business
 * photos ask for real pictures without added text.
 */
export const PICTURE_POST_PLATFORMS: readonly Platform[] = ["instagram", "facebook_page", "x", "linkedin", "pinterest"];

export const AUTO_FILL_POOL_DAYS = 60;
export const AUTO_FILL_MAX_CANDIDATES = 30;
export const FILL_NOW_LEAD_MS = 12 * 3_600_000;
export const FILL_NOW_SPAN_MS = 7 * 86_400_000;

export function isUsableTimeZone(zone: unknown): zone is string {
  if (typeof zone !== "string" || zone.length === 0) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

interface Wall {
  year: number;
  month: number; // 1-12
  day: number;
  hour: number;
  minute: number;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  let format = formatters.get(timeZone);
  if (!format) {
    format = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
    });
    formatters.set(timeZone, format);
  }
  return format;
}

/** The zone's wall clock at an instant. */
function wallAt(ms: number, timeZone: string): Wall & { second: number } {
  const out: Record<string, number> = {};
  for (const part of formatterFor(timeZone).formatToParts(new Date(ms))) {
    if (part.type !== "literal") out[part.type] = Number(part.value);
  }
  return {
    year: out.year,
    month: out.month,
    day: out.day,
    // Some engines print midnight as 24 even with h23.
    hour: out.hour % 24,
    minute: out.minute,
    second: out.second,
  };
}

/** The zone's offset from UTC at an instant, in ms (positive east). */
function offsetAt(ms: number, timeZone: string): number {
  const w = wallAt(ms, timeZone);
  const asUtc = Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second);
  // Drop milliseconds: the formatter works in whole seconds.
  return asUtc - Math.floor(ms / 1000) * 1000;
}

/**
 * The instant a wall-clock time happens in a zone. In the autumn overlap the
 * wall time happens twice and the first (earlier) instant wins. A time the
 * spring change skips is moved to the instant after the gap, so a 02:30 slot
 * still posts that day and never an hour early. Works on either side of UTC.
 */
export function zonedWallTimeToUtc(wall: Wall, timeZone: string): Date {
  const guess = Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute);
  // The offsets in force a day before and after cover both sides of any one change.
  const offsets = new Set([
    offsetAt(guess - 86_400_000, timeZone),
    offsetAt(guess + 86_400_000, timeZone),
  ]);
  const candidates = [...offsets].map((offset) => guess - offset).sort((a, b) => a - b);
  const valid = candidates.filter((ms) => {
    const shown = wallAt(ms, timeZone);
    return (
      shown.year === wall.year &&
      shown.month === wall.month &&
      shown.day === wall.day &&
      shown.hour === wall.hour &&
      shown.minute === wall.minute
    );
  });
  // No candidate shows the time: it falls in the gap, and the latest candidate is just after it.
  return new Date(valid.length > 0 ? valid[0] : candidates[candidates.length - 1]);
}

interface CivilDate {
  year: number;
  month: number;
  day: number;
}

function addDays(date: CivilDate, days: number): CivilDate {
  const d = new Date(Date.UTC(date.year, date.month - 1, date.day + days));
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

function weekdayOf(date: CivilDate): number {
  return new Date(Date.UTC(date.year, date.month - 1, date.day)).getUTCDay();
}

function dateKey(date: CivilDate): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.year}-${pad(date.month)}-${pad(date.day)}`;
}

function startOfDay(date: CivilDate, timeZone: string): Date {
  return zonedWallTimeToUtc({ ...date, hour: 0, minute: 0 }, timeZone);
}

/**
 * Next Monday 00:00 to the Monday after, in the owner's zone. Only from
 * Thursday to Sunday (local), so each week is filled once with days to spare.
 */
export function weekToFill(
  now: Date,
  timeZone: string,
): { weekKey: string; start: Date; end: Date } | null {
  const local = wallAt(now.getTime(), timeZone);
  const today = { year: local.year, month: local.month, day: local.day };
  const weekday = weekdayOf(today);
  if (weekday >= 1 && weekday <= 3) return null;
  const daysToMonday = (8 - weekday) % 7 || 7;
  const monday = addDays(today, daysToMonday);
  return {
    weekKey: dateKey(monday),
    start: startOfDay(monday, timeZone),
    end: startOfDay(addDays(monday, 7), timeZone),
  };
}

export function fillNowPeriod(now: Date): { start: Date; end: Date } {
  return {
    start: new Date(now.getTime() + FILL_NOW_LEAD_MS),
    end: new Date(now.getTime() + FILL_NOW_SPAN_MS),
  };
}

/**
 * Each slot's wall time on each matching local day inside `[start, end)`,
 * ascending, minus times too close to `now` or within SLOT_TAKEN_WITHIN_MS of
 * a taken time.
 */
export function freeAutoFillTimes(
  slots: readonly PostingSlot[],
  taken: readonly Date[],
  period: { start: Date; end: Date },
  timeZone: string,
  now: Date,
): Date[] {
  const startMs = period.start.getTime();
  const endMs = period.end.getTime();
  const earliest = now.getTime() + SLOT_LEAD_MS;
  const takenMs = taken.map((d) => d.getTime());
  const parsed = slots.flatMap((slot) => {
    const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(slot.time);
    return m ? [{ day: slot.day, hour: Number(m[1]), minute: Number(m[2]) }] : [];
  });

  // A day either side covers zones whose local date differs from UTC's.
  const first = wallAt(startMs, timeZone);
  const last = wallAt(endMs, timeZone);
  const lastDay = addDays({ year: last.year, month: last.month, day: last.day }, 1);
  const found = new Set<number>();
  let cursor = addDays({ year: first.year, month: first.month, day: first.day }, -1);
  for (let guard = 0; guard < 400 && dateKey(cursor) <= dateKey(lastDay); guard++) {
    const weekday = weekdayOf(cursor);
    for (const slot of parsed) {
      if (slot.day !== weekday) continue;
      const at = zonedWallTimeToUtc({ ...cursor, hour: slot.hour, minute: slot.minute }, timeZone).getTime();
      if (at < startMs || at >= endMs || at < earliest) continue;
      if (takenMs.some((t) => Math.abs(t - at) <= SLOT_TAKEN_WITHIN_MS)) continue;
      found.add(at);
    }
    cursor = addDays(cursor, 1);
  }
  return [...found].sort((a, b) => a - b).map((ms) => new Date(ms));
}

export interface AutoFillSettingsInput {
  enabled: boolean;
  platforms: Platform[];
  includeChildren: boolean;
  timeZone: string;
  /** The color of the pictures the app makes; null for the logo's own. Left out: the stored one stays. */
  brandColor?: string | null;
}

/** The switch "When photos run out" and its color, each saved alone or both, so that nothing else of auto-fill changes. */
export interface PictureSettings {
  picturePosts?: boolean;
  /** As above. */
  brandColor?: string | null;
}

/** A color as Workspace.brandColor holds it and a color input gives it: "#rrggbb" in lower case. */
export function isBrandColor(value: unknown): value is string {
  return typeof value === "string" && /^#[0-9a-f]{6}$/.test(value);
}

const COLOR_ERROR = "That color couldn't be read. Choose it again.";
const isColorChoice = (value: unknown): value is string | null | undefined =>
  value === undefined || value === null || isBrandColor(value);

export function parsePictureSettings(
  input: Record<string, unknown>,
): { ok: true; value: PictureSettings } | { ok: false; error: string } {
  const { picturePosts, brandColor } = input;
  const colorAlone = picturePosts === undefined && brandColor !== undefined;
  if (typeof picturePosts !== "boolean" && !colorAlone) return { ok: false, error: "Send picturePosts as true or false." };
  if (!isColorChoice(brandColor)) return { ok: false, error: COLOR_ERROR };
  return {
    ok: true,
    value: { ...(typeof picturePosts === "boolean" ? { picturePosts } : {}), ...(brandColor === undefined ? {} : { brandColor }) },
  };
}

export function parseAutoFillSettings(
  body: unknown,
): { ok: true; value: AutoFillSettingsInput } | { ok: false; error: string } {
  const input = (typeof body === "object" && body !== null ? body : {}) as Record<string, unknown>;
  if (typeof input.enabled !== "boolean" || typeof input.includeChildren !== "boolean") {
    return { ok: false, error: "Send enabled and includeChildren as true or false." };
  }
  if (!isUsableTimeZone(input.timeZone)) {
    return {
      ok: false,
      error: "Your browser's time zone wasn't recognised. Reload the page and try again.",
    };
  }
  if (!Array.isArray(input.platforms)) {
    return { ok: false, error: "Unknown platform." };
  }
  const platforms: Platform[] = [];
  for (const entry of input.platforms) {
    if (entry === "tiktok") {
      return {
        ok: false,
        error: "TikTok can't be auto-filled: TikTok asks you to choose each post's settings yourself.",
      };
    }
    const known = AUTO_FILL_OFFERED_PLATFORMS.find((p) => p === entry);
    if (!known) return { ok: false, error: "Unknown platform." };
    if (!platforms.includes(known)) platforms.push(known);
  }
  if (input.enabled && platforms.length === 0) {
    return { ok: false, error: "Choose at least one platform for auto-fill." };
  }
  // A page opened before 28 Dec 2026 sends none.
  const { brandColor } = input;
  if (!isColorChoice(brandColor)) return { ok: false, error: COLOR_ERROR };
  return {
    ok: true,
    value: {
      enabled: input.enabled,
      platforms,
      includeChildren: input.includeChildren,
      timeZone: input.timeZone,
      ...(brandColor === undefined ? {} : { brandColor }),
    },
  };
}
