import { after } from "next/server";

import { cutBlobUrls } from "@/lib/blobKey";
import { logger } from "@/lib/logger";
import { parseAdminEmails } from "@/lib/operator";
import { consumeFixedWindow } from "@/lib/rateLimit";
import { redactLinkTokens } from "@/lib/sentryRedaction";
import { SUPPORT_EMAIL } from "@/lib/siteInfo";
import { truncateGraphemesAtWord } from "@/lib/truncate";
import { sendEmail } from "@/server/notifications/email";
import { giveBackOneUse, sendOncePer } from "@/server/notifications/onceADay";

/**
 * R82-OP: the one way the operator hears that something is wrong, from where it
 * happens. One person runs the service with no monitoring; the database ran out
 * of hours on 21-22 Nov and /reports crashed for 19 hours on 15-16 Nov, and
 * nobody was told either time. docs/OPERATING.md lists every kind.
 *
 * At most one email per kind an hour for the whole service: Vercel runs several
 * instances, and every email spends Resend's daily quota, which customers'
 * password resets share. The hour is claimed in the database (sendOncePer, the
 * rule every once-per-window email uses) when it answers within
 * OPERATOR_NOTICE_CLAIM_BOUND_MS; when the database is down or slow (often the
 * very thing being reported) each process falls back to its own in-memory hour.
 * R100-I: and at most OPERATOR_NOTICES_PER_KIND_PER_DAY of a kind a UTC day,
 * counted the same way (the database, else each process's memory; a quick
 * notice by its process's memory only), since the
 * notices share the day's email allowance with resets and failure emails.
 * R101-N: a place is used only by a notice that went: a send that fails gives
 * its database place back, as it gives back the hour, and each process counts only the notices it sent.
 * Never throws and never waits longer than OPERATOR_NOTICE_SEND_BOUND_MS.
 * Callers pass workspace ids, platform names, codes, counts and route paths
 * only; every line is still scrubbed here, so a token, a customer's address or
 * a key in an error message never reaches the email.
 */

export type OperatorNoticeKind =
  | "server-error"
  | "pool-refused"
  | "scanner-overdue"
  | "ai-provider"
  | "ai-writing-model"
  | "x-access"
  | "platform-api"
  | "self-check"
  | "email-cap"
  | "ai-new-pool"
  | "security-notice-failed"
  | "operator-email-changed"
  | "platform-credentials"
  | "storage-high"
  | "storage-unmeasured"
  | "youtube-uploads-high"
  | "youtube-upload-waiting"
  | "youtube-units-high";

const NOTICE_INTERVAL_MS = 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/** R100-I: the most notices of one kind in a UTC day. */
export const OPERATOR_NOTICES_PER_KIND_PER_DAY = 4;

/** The longest a notice may hold its caller. */
export const OPERATOR_NOTICE_SEND_BOUND_MS = 5_000;

/**
 * The bound of a quick notice (onRequestError: Next awaits that hook before it
 * answers the failed request, and after() is not promised in its scope): the
 * whole notice, the database's short claim included, holds the request at most
 * this long.
 */
export const OPERATOR_NOTICE_QUICK_BOUND_MS = 1_000;
/**
 * R83: how long a quick notice waits for the database's hourly claim before this
 * process's own hour decides, so a page failing on many instances is one email
 * an hour for the whole service while the database answers, and the failed
 * request is still held at most OPERATOR_NOTICE_QUICK_BOUND_MS.
 */
export const OPERATOR_NOTICE_QUICK_CLAIM_BOUND_MS = 300;

/** How long the database may take to claim the hour before the in-memory hour is used. */
export const OPERATOR_NOTICE_CLAIM_BOUND_MS = 1_500;

/** Each line, and the subject, is cut to this many characters (at a word). */
export const OPERATOR_LINE_MAX = 300;

/** The most lines one email holds; more end with "and N more lines". */
export const OPERATOR_LINES_MAX = 40;

const sentAt = new Map<OperatorNoticeKind, number>();
/**
 * The notices of each kind this process sent on one UTC day (its start, ms):
 * the day's count when the database can't keep it. R101-N: only notices that
 * went, never an hour another instance held or a day the database called full.
 */
const sentToday = new Map<OperatorNoticeKind, { day: number; count: number }>();

/** For tests: forget every notice sent in this process. */
export function resetOperatorNoticesForTest(): void {
  sentAt.clear();
  sentToday.clear();
}

/** How many notices of `kind` this process sent on the UTC day of `now`. */
function processCountToday(kind: OperatorNoticeKind, now: number): number {
  const entry = sentToday.get(kind);
  return entry && entry.day === Math.floor(now / DAY_MS) * DAY_MS ? entry.count : 0;
}

/** Whether this process sent (or tried) a notice of this kind within the hour, so a caller can skip the work of building one. */
export function operatorNoticeRecentlySent(kind: OperatorNoticeKind, now: number = Date.now()): boolean {
  const last = sentAt.get(kind);
  return last !== undefined && now - last < NOTICE_INTERVAL_MS;
}

// Redact what is secret, keep what is structure: route paths, cuid ids and
// ALL_CAPS codes are the information. Link tokens (/c/, /u/, /v/, /join/ and
// their API routes) and query values go by lib/sentryRedaction's rule.
const EMAIL_ADDRESS = /[^\s@<>"'/]+@[^\s@<>"'/]+\.[^\s@<>"'/]+/g;
const BEARER = /\bBearer\s+\S+/gi;
const SECRET_PAIR = /\b(token|secret|password|key|code|signature|sig)=[^\s&]+/gi;
const JWT = /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g;
/** API keys by their prefix: OpenAI's sk-/sk-proj-, xAI's xai-, Stripe's, Google's ya29. */
const PREFIXED_KEY = /\b(?:sk|pk|rk|xai|whsec)[-_][A-Za-z0-9_-]{12,}|\bya29\.[A-Za-z0-9_.-]+/g;
/**
 * A long run of base64 characters that mixes upper case, lower case and digits:
 * a secret. A path's segments are split at "/", a cuid has no upper case and a
 * code no lower case, so none of them is taken.
 */
const MIXED_RUN = /[A-Za-z0-9+=_-]{32,}/g;
const LONGEST_INPUT = 4_000;

/** One line, secrets hidden and cut at a word to OPERATOR_LINE_MAX. Exported for its test. */
export function scrubOperatorLine(text: string): string {
  // A stored file's address ends in the customer's file name: cut to its host and lead first.
  const cleaned = redactLinkTokens(cutBlobUrls(truncateGraphemesAtWord(text, LONGEST_INPUT)))
    .replace(EMAIL_ADDRESS, "[address]")
    .replace(BEARER, "Bearer [hidden]")
    .replace(JWT, "[hidden]")
    .replace(PREFIXED_KEY, "[hidden]")
    .replace(SECRET_PAIR, "$1=[hidden]")
    .replace(MIXED_RUN, (run) => (/[a-z]/.test(run) && /[A-Z]/.test(run) && /[0-9]/.test(run) ? "[hidden]" : run))
    .replace(/\s+/g, " ")
    .trim();
  return truncateGraphemesAtWord(cleaned, OPERATOR_LINE_MAX);
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function recipients(): string[] {
  const admins = [...parseAdminEmails(process.env.ADMIN_EMAILS)];
  return admins.length > 0 ? admins : [SUPPORT_EMAIL];
}

/** The email: every line scrubbed; past OPERATOR_LINES_MAX, the rest are counted, never dropped silently. */
function buildEmail(kind: OperatorNoticeKind, subject: string, lines: readonly string[]): { subject: string; html: string } {
  const kept = lines.slice(0, OPERATOR_LINES_MAX).map((line) => `<p>${escapeHtml(scrubOperatorLine(line))}</p>`);
  if (lines.length > OPERATOR_LINES_MAX) kept.push(`<p>And ${lines.length - OPERATOR_LINES_MAX} more lines.</p>`);
  kept.push(`<p>Notice: ${kind}. What to do: docs/OPERATING.md.</p>`);
  return { subject: `Vibe Socials: ${scrubOperatorLine(subject)}`, html: kept.join("\n") };
}

/** The UTC day's key and end for the database's count. */
function dayWindow(now: number): { key: string; resetAt: Date } {
  const start = Math.floor(now / DAY_MS) * DAY_MS;
  return { key: new Date(start).toISOString().slice(0, 10), resetAt: new Date(start + DAY_MS) };
}

/** The hour's key and end for the database claim. */
function hourWindow(now: number): { key: string; resetAt: Date } {
  const start = Math.floor(now / NOTICE_INTERVAL_MS) * NOTICE_INTERVAL_MS;
  return { key: new Date(start).toISOString().slice(0, 13), resetAt: new Date(start + NOTICE_INTERVAL_MS) };
}

/**
 * Emails the operator about `kind`, unless one went within the hour (this
 * process, or any process by the database's claim). True when any
 * recipient's send went (R102). A send that fails, throws or outlasts the bound is one
 * logger.error (the kind and why, never the error's text) and nothing else.
 */
export async function notifyOperator(
  kind: OperatorNoticeKind,
  subject: string,
  lines: readonly string[],
  options: { quick?: boolean } = {},
): Promise<boolean> {
  const timers: Array<ReturnType<typeof setTimeout>> = [];
  const wait = <T>(ms: number, value: T) =>
    new Promise<T>((resolve) => {
      timers.push(setTimeout(() => resolve(value), ms));
    });
  try {
    const now = Date.now();
    if (operatorNoticeRecentlySent(kind, now)) return false;
    if (processCountToday(kind, now) >= OPERATOR_NOTICES_PER_KIND_PER_DAY) return false;
    sentAt.set(kind, now);
    const today = Math.floor(now / DAY_MS) * DAY_MS;
    const email = buildEmail(kind, subject, lines);
    const sendAll = (): Promise<string> =>
      Promise.all(recipients().map((to) => sendEmail({ to, ...email }, { label: "operator-notice" })))
        .then(
          // R102: the notice went when any address got it; then it keeps the hour and
          // its day's place, so one address the email service keeps refusing (a typo
          // in ADMIN_EMAILS) cannot turn every try into "not sent" and lift the cap.
          (outcomes) => (outcomes.some(Boolean) ? "sent" : "not sent"),
          // Settled here, so a send that fails after the bound is never an
          // unhandled rejection; the error is not logged (it could hold an address).
          () => "threw",
        )
        .then((result) => {
          // By the send's own answer, not the bound: one that answers late still went.
          if (result === "sent") sentToday.set(kind, { day: today, count: processCountToday(kind, today) + 1 });
          return result;
        });

    // R100-I: the service's count for the day, in the store that just claimed
    // the hour. When it fails (consumeFixedWindow then allows) or is slow,
    // this process's own count (checked above) decides. A quick notice makes
    // no second database call inside its one second: its process's count decides.
    const day = dayWindow(now);
    const dayKey = `operator-notices:${kind}:${day.key}`;
    /** "counted": the database took one of the day's places, to give back if the send fails. */
    const withinServiceDay = async (bound: number): Promise<"counted" | "uncounted" | "day-full"> => {
      if (options.quick) return "uncounted";
      const counted = await Promise.race([
        Promise.resolve()
          .then(() =>
            consumeFixedWindow({
              key: dayKey,
              limit: OPERATOR_NOTICES_PER_KIND_PER_DAY,
              resetAt: day.resetAt,
            }),
          )
          .catch(() => null),
        wait(bound, null),
      ]);
      if (counted === null) return "uncounted";
      return counted.allowed ? "counted" : "day-full";
    };

    // The database's claim, bounded: `claimed` settles when the hour is
    // claimed (the send starts) or sendOncePer answers without sending.
    let abandoned = false;
    let sending: Promise<string> | null = null;
    let settleClaim!: (value: "claimed" | "not claimed") => void;
    const claimed = new Promise<"claimed" | "not claimed">((resolve) => (settleClaim = resolve));
    const claimBound = options.quick ? OPERATOR_NOTICE_QUICK_CLAIM_BOUND_MS : OPERATOR_NOTICE_CLAIM_BOUND_MS;
    const sendBound = (options.quick ? OPERATOR_NOTICE_QUICK_BOUND_MS : OPERATOR_NOTICE_SEND_BOUND_MS) - claimBound;
    const { key, resetAt } = hourWindow(now);
    const once = sendOncePer(
      { key: `operator-notice:${kind}:${key}`, resetAt, keysFrom: null },
      async () => {
        // Too late: this process already fell back to its own hour.
        if (abandoned) return false;
        settleClaim("claimed");
        sending = withinServiceDay(claimBound).then(async (place) => {
          if (place === "day-full") return "day-full";
          const result = await sendAll();
          if (result !== "sent" && place === "counted") await giveBackOneUse(dayKey).catch(() => {});
          return result;
        });
        return (await sending) === "sent";
      },
      () => {},
    ).then(
      (outcome) => {
        settleClaim("not claimed");
        return outcome;
      },
      () => {
        settleClaim("not claimed");
        return "failed" as const;
      },
    );

    const claim = await Promise.race([claimed, wait(claimBound, "slow" as const)]);
    let outcome: string;
    if (claim === "claimed") {
      outcome = await Promise.race([sending!, wait(sendBound, "timeout")]);
    } else {
      const answered = claim === "slow" ? null : await once;
      // Another process holds or sent this hour's notice.
      if (answered === "skipped" || answered === "held") return false;
      // The database is down or slow: this process's own hour decides.
      abandoned = true;
      outcome = await Promise.race([sendAll(), wait(sendBound, "timeout")]);
    }
    if (outcome === "sent") return true;
    // The day's notices of this kind went already: not a failure.
    if (outcome === "day-full") return false;
    logger.error("[operator] Couldn't email the operator", { kind, reason: outcome });
    return false;
  } catch {
    logger.error("[operator] Couldn't email the operator", { kind, reason: "threw" });
    return false;
  } finally {
    for (const timer of timers) clearTimeout(timer);
  }
}

/**
 * notifyOperator without holding a customer's request: after the response
 * (after(), Next's waitUntil) inside a request; awaited where there is no
 * request to answer (a script, a test). Never throws.
 */
export async function notifyOperatorAfterResponse(
  kind: OperatorNoticeKind,
  subject: string,
  lines: readonly string[],
): Promise<void> {
  try {
    after(() => notifyOperator(kind, subject, lines).then(() => undefined));
    return;
  } catch {
    // Outside a request scope after() throws: send now instead.
  }
  await notifyOperator(kind, subject, lines);
}

/**
 * R82-OP, the AI routes: a provider answer that only the operator can fix.
 * Production uses OpenAI; xAI is covered for when its key is set.
 *  - 401 (our key), 403 (our project or region refused), 402 (our credits);
 *  - a 429 whose error code is insufficient_quota, or whose message speaks of
 *    quota, billing or credit (OpenAI's "You exceeded your current quota,
 *    please check your plan and billing details");
 *  - xAI's 400 or 403 whose body says the key is invalid or the credits are
 *    used up.
 *  - R115-C: a 404 or 400 that says the model does not exist (aiModelRefused):
 *    a mistyped or retired *_TEXT_MODEL / *_VISION_MODEL setting; R118-AI: or
 *    a 400 that says the model does not take a setting we send.
 * An ordinary 429 (tokens or requests per minute) and a 5xx are the provider's
 * own and pass, as does any other 400. `body` is the provider's parsed answer.
 */
export function aiProviderRefusedUs(status: number, body: unknown): boolean {
  if (status === 401 || status === 402 || status === 403) return true;
  if (aiModelRefused(status, body)) return true;
  if (status !== 429 && status !== 400) return false;
  const text = aiErrorText(body);
  if (status === 429) return /insufficient_quota|quota|billing|credit/i.test(text);
  return /incorrect api key|invalid api key|api key (?:is )?invalid|invalid[_ ]?key|credits?\b.*(?:exhausted|used up|run out|insufficient)|(?:no|any|insufficient|exhausted) credits?/i.test(text);
}

/** The text fields of a provider's error answer (OpenAI's nested error object, or xAI's flat code and error). */
function aiErrorText(body: unknown): string {
  const answer = body as { error?: unknown; code?: unknown } | null;
  const error = answer?.error;
  const fields =
    typeof error === "object" && error !== null
      ? [(error as Record<string, unknown>).code, (error as Record<string, unknown>).type, (error as Record<string, unknown>).message]
      : [error, answer?.code];
  return fields.filter((field): field is string => typeof field === "string").join(" ");
}

/**
 * R115-C: the provider does not know the model we asked for (OpenAI's 404
 * model_not_found, xAI's 404 or 400 "model ... does not exist" / "Model not
 * found"). Every request fails the same way until the setting is corrected.
 * R118-AI: and the model refuses a request setting we send for it (OpenAI's
 * 400 unsupported_parameter / unsupported_value, such as max_tokens or a
 * temperature on a reasoning model): equally ours, and equally every request.
 * And a 403 that says this key may not use the model.
 */
export function aiModelRefused(status: number, body: unknown): boolean {
  if (status !== 404 && status !== 400 && status !== 403) return false;
  const text = aiErrorText(body);
  if (status === 400 && /unsupported[_ ](?:parameter|value)/i.test(text)) return true;
  if (status === 403 && /access to (?:the )?model|to use the model/i.test(text)) return true;
  return /model_not_found|model not found|invalid model|unknown model|\bmodel\b.*?\b(?:does not exist|not found)/i.test(text);
}

/**
 * R100-I: the operator's notice when a platform's token endpoint refused our
 * own app's credentials (invalid_client): who refused, the platform, and the
 * variables that hold the app's id and secret. No token and no account.
 */
export function platformCredentialsNotice(provider: string, platform: string, variables: string): [string, string[]] {
  return [
    `${provider} refused Vibe Socials' own app credentials`,
    [
      `Platform: ${platform}. The token refresh was answered invalid_client: the app's client id or secret is wrong, was rotated, or the app was disabled.`,
      `Check the app in ${provider}'s developer console and the values of ${variables} in Vercel; after a change, redeploy production.`,
      "Connections are left as they are. Customers read that the platform refused Vibe Socials' own sign-in and that there is nothing for them to do.",
    ],
  ];
}

/** What the person reads then, by what they asked the AI for. */
export const AI_UNAVAILABLE_MESSAGES = {
  caption: "AI captions aren't available right now. This is on our side. Write the caption yourself for now.",
  description: "AI descriptions aren't available right now. This is on our side. Write the description yourself for now.",
  reply: "AI replies aren't available right now. This is on our side. Write the reply yourself for now.",
  website: "The AI can't read websites right now. This is on our side. Type a few lines yourself for now.",
  pictures: "The AI can't write picture posts right now. This is on our side. Try again later.",
} as const;

/**
 * The operator's notice for such an answer, as notifyOperator's subject and
 * lines: the route, the provider and the status; for a model the provider does
 * not know (R115-C), the model sent and the setting that chose it (model names
 * are not secret). `standIn` is the model that wrote the text instead.
 */
export function aiProviderNotice(
  route: string,
  provider: string,
  status: number,
  model?: { setting: string; value: string; standIn?: string },
): [string, string[]] {
  const advice = model
    ? [
        // R118-AI: one notice for both causes aiModelRefused finds.
        `The provider refused the model ${truncateGraphemesAtWord(model.value, 80)}: it does not know it, this key cannot use it, or it does not take a request setting that app/src/lib/llm.ts sends it.`,
        `Set ${model.setting} in Vercel to a model the provider offers (or remove it to use the default), then redeploy production. If the model is the right one, update app/src/lib/llm.ts for it.`,
        model.standIn
          ? `Customers still get their text: ${truncateGraphemesAtWord(model.standIn, 80)} writes meanwhile, less well.`
          : "Customers read that AI is unavailable and write their own text meanwhile.",
      ]
    : ["Check the API key and the credits or quota at the provider. Customers read that AI is unavailable and write their own text meanwhile."];
  const refused = model?.standIn ? `the model ${truncateGraphemesAtWord(model.value, 80)}` : "Vibe Socials";
  return [`The AI provider refused ${refused} (${status})`, [`Route: ${route}`, `Provider: ${provider}, status ${status}`, ...advice]];
}
