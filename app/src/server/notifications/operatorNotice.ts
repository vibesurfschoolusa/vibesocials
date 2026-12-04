import { logger } from "@/lib/logger";
import { parseAdminEmails } from "@/lib/operator";
import { SUPPORT_EMAIL } from "@/lib/siteInfo";
import { truncateGraphemesAtWord } from "@/lib/truncate";
import { sendEmail } from "@/server/notifications/email";

/**
 * R82-OP: the one way the operator hears that something is wrong, from where it
 * happens. One person runs the service with no monitoring; the database ran out
 * of hours on 21-22 Nov and /reports crashed for 19 hours on 15-16 Nov, and
 * nobody was told either time. docs/OPERATING.md lists every kind.
 *
 * Kept in memory, per server process, not in the database: it must still work
 * when the database is the thing that is down (so not sendOncePer). At most
 * one email per kind an hour per process, like xClient's credits alert.
 * Never throws and never waits longer than OPERATOR_NOTICE_SEND_BOUND_MS.
 * Callers pass workspace ids, platform names, codes, counts and route paths
 * only; every line is still cut and scrubbed here, so a token, a customer's
 * address or a long blob in an error message never reaches the email.
 */

export type OperatorNoticeKind =
  | "server-error"
  | "pool-refused"
  | "scanner-overdue"
  | "ai-provider"
  | "x-access"
  | "platform-api"
  | "self-check";

const NOTICE_INTERVAL_MS = 60 * 60 * 1000;

/** The longest a notice may hold its caller. */
export const OPERATOR_NOTICE_SEND_BOUND_MS = 5_000;

/** Each line, and the subject, is cut to this many characters. */
const LINE_MAX = 200;

const sentAt = new Map<OperatorNoticeKind, number>();

/** For tests: forget every notice sent. */
export function resetOperatorNoticesForTest(): void {
  sentAt.clear();
}

/** Whether a notice of this kind went (or was tried) within the hour, so a caller can skip the work of building one. */
export function operatorNoticeRecentlySent(kind: OperatorNoticeKind, now: number = Date.now()): boolean {
  const last = sentAt.get(kind);
  return last !== undefined && now - last < NOTICE_INTERVAL_MS;
}

// An email address, a bearer value, a key=value secret and any long run of
// token characters (API keys, JWTs, signed URLs' signatures).
const EMAIL_ADDRESS = /[^\s@<>"']+@[^\s@<>"']+\.[^\s@<>"']+/g;
const BEARER = /\bBearer\s+\S+/gi;
const SECRET_PAIR = /\b(token|secret|password|key|code|signature|sig)=[^\s&]+/gi;
const LONG_TOKEN = /[A-Za-z0-9_\-.~+/=]{32,}/g;

function scrub(text: string): string {
  const cleaned = text
    .replace(EMAIL_ADDRESS, "[address]")
    .replace(BEARER, "Bearer [hidden]")
    .replace(SECRET_PAIR, "$1=[hidden]")
    .replace(LONG_TOKEN, "[hidden]")
    .replace(/\s+/g, " ")
    .trim();
  return truncateGraphemesAtWord(cleaned, LINE_MAX);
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

/**
 * Emails the operator about `kind`, unless one went within the hour. True when
 * every recipient's send went. A send that fails, throws or outlasts the bound
 * is one logger.error (its error's name only) and nothing else.
 */
export async function notifyOperator(
  kind: OperatorNoticeKind,
  subject: string,
  lines: readonly string[],
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const now = Date.now();
    if (operatorNoticeRecentlySent(kind, now)) return false;
    sentAt.set(kind, now);

    const email = {
      subject: `Vibe Socials: ${scrub(subject)}`,
      html: [...lines.map((line) => `<p>${escapeHtml(scrub(line))}</p>`), `<p>Notice: ${kind}. What to do: docs/OPERATING.md.</p>`].join(
        "\n",
      ),
    };
    const sends = Promise.all(
      recipients().map((to) => sendEmail({ to, ...email }, { label: "operator-notice" })),
      // Settled here, so a send that fails after the bound is never an unhandled rejection.
    ).then(
      (outcomes) => (outcomes.every(Boolean) ? "sent" : "not sent"),
      (error: unknown) => (error instanceof Error ? error.name : "unknown"),
    );
    const bound = new Promise<string>((resolve) => {
      timer = setTimeout(() => resolve("timeout"), OPERATOR_NOTICE_SEND_BOUND_MS);
    });
    const outcome = await Promise.race([sends, bound]);
    if (outcome === "sent") return true;
    logger.error("[operator] Couldn't email the operator", { kind, reason: outcome });
    return false;
  } catch (error) {
    logger.error("[operator] Couldn't email the operator", {
      kind,
      error: error instanceof Error ? error.name : "unknown",
    });
    return false;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * R82-OP, the AI routes: a provider answer that only the operator can fix, our
 * key (401), our credits (402) or our quota (a 429 whose error says
 * insufficient_quota or quota). Any other 429 is the provider's own rate
 * limit, which passes. `body` is the provider's parsed error answer.
 */
export function aiProviderRefusedUs(status: number, body: unknown): boolean {
  if (status === 401 || status === 402) return true;
  if (status !== 429) return false;
  const error = (body as { error?: unknown } | null)?.error;
  const fields =
    typeof error === "object" && error !== null
      ? [(error as Record<string, unknown>).code, (error as Record<string, unknown>).type, (error as Record<string, unknown>).message]
      : [error];
  return fields.some((field) => typeof field === "string" && /insufficient_quota|quota|credits/i.test(field));
}

/** What the person reads then, by what they asked the AI for. */
export const AI_UNAVAILABLE_MESSAGES = {
  caption: "AI captions aren't available right now. This is on our side. Write the caption yourself for now.",
  description: "AI descriptions aren't available right now. This is on our side. Write the description yourself for now.",
  reply: "AI replies aren't available right now. This is on our side. Write the reply yourself for now.",
} as const;

/** The operator's notice for such an answer, as notifyOperator's subject and lines: the route, the provider and the status only. */
export function aiProviderNotice(route: string, provider: string, status: number): [string, string[]] {
  return [
    `The AI provider refused Vibe Socials (${status})`,
    [
      `Route: ${route}`,
      `Provider: ${provider}, status ${status}`,
      "Check the API key and the credits or quota at the provider. Customers read that AI is unavailable and write their own text meanwhile.",
    ],
  ];
}
