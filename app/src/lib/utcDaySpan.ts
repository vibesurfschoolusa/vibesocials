import {
  DAILY_POST_LIMIT_CODE,
  firstDayEndsLocal,
  OWNER_DAILY_POST_LIMIT_CODE,
  SERVICE_DAILY_POST_LIMIT_CODE,
  utcDayRange,
} from "@/lib/usageLimits";

/**
 * R82-T: the daily post limits (the workspace's, one person's, the service's
 * and the new-account pool's) count a UTC day, while the person reads local
 * times everywhere else. A page refused for one of them adds what that UTC
 * day covers in the browser's own zone, from the instant it sent, so the
 * person can find the posts that filled it. Matched on the code, never the text.
 */
const UTC_DAY_LIMIT_CODES = new Set<unknown>([
  DAILY_POST_LIMIT_CODE,
  OWNER_DAILY_POST_LIMIT_CODE,
  SERVICE_DAILY_POST_LIMIT_CODE,
]);

function browserTimeZone(): string | undefined {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone;
  } catch {
    return undefined;
  }
}

/**
 * "That UTC day, Tuesday, December 8, runs from Monday, 6:00 PM CST to
 * Tuesday, 6:00 PM CST your time." Each end is written on its own, so a day
 * the clocks change shows its true local times. Null without a usable zone
 * or a valid instant.
 */
export function utcDaySpanSentence(instant: Date, timeZone: string | undefined = browserTimeZone()): string | null {
  if (Number.isNaN(instant.getTime())) return null;
  const { start, end } = utcDayRange(instant);
  const from = firstDayEndsLocal({ firstDayEnds: start, timeZone });
  const to = firstDayEndsLocal({ firstDayEnds: end, timeZone });
  if (!from || !to) return null;
  const day = instant.toLocaleDateString("en-US", { timeZone: "UTC", weekday: "long", month: "long", day: "numeric" });
  return `That UTC day, ${day}, runs from ${from} to ${to} your time.`;
}

/** `text`, with the span sentence added when `body` carries a daily-limit code and the page sent an instant. */
export function withUtcDaySpan(
  text: string,
  body: unknown,
  sentInstant: string | Date | null | undefined,
  timeZone: string | undefined = browserTimeZone(),
): string {
  const code = typeof body === "object" && body !== null ? (body as { code?: unknown }).code : undefined;
  if (!UTC_DAY_LIMIT_CODES.has(code) || !sentInstant) return text;
  const span = utcDaySpanSentence(new Date(sentInstant), timeZone);
  return span ? `${text} ${span}` : text;
}
