import { prisma } from "@/lib/db";
import { emailLimitKey, limitKeyHash } from "@/lib/emailLimitKey";
import { logger } from "@/lib/logger";
import { consumeFixedWindow } from "@/lib/rateLimit";
import { SUPPORT_EMAIL } from "@/lib/siteInfo";
import { accountEmailsPerDay, utcDayKey, utcDayRange } from "@/lib/usageLimits";
import { sendEmailOutcome } from "@/server/notifications/email";
import { notifyOperatorAfterResponse } from "@/server/notifications/operatorNotice";
import { appLinkBase } from "@/lib/siteOrigin";

/**
 * Account lifecycle (scale-readiness spec §A) — password-reset and
 * email-verification emails.
 *
 * Two pure builders (`buildPasswordResetEmail` / `buildVerifyEmail`) decide
 * WHAT to send, and `deliverAccountEmail` (impure) decides whether it CAN be
 * sent and does so fail-safely. The raw token appears exactly once per body,
 * inside a URL FRAGMENT (`#<token>`, never `?token=`) so it is never sent to a
 * server, logged in access logs, or leaked via the Referer header (SEC-1).
 *
 * `deliverAccountEmail` sends with `server/notifications/email.ts`, the one
 * sender (R92-E: so every account email counts in the service's day of email),
 * and returns a boolean so auth routes can present a uniform response without
 * branching on whether email is actually configured.
 */

export interface AccountEmail {
  subject: string;
  html: string;
  text: string;
}

export interface BuildAccountEmailOptions {
  /** Recipient address (used by the caller for delivery; not rendered). */
  to: string;
  /** The RAW token — embedded once, in the link fragment. */
  rawToken: string;
  /** App origin, e.g. `https://app.vibesocials.com` (NEXTAUTH_URL). */
  baseUrl: string;
}

interface AccountEmailContent {
  heading: string;
  intro: string;
  actionLabel: string;
  /** Path + fragment appended to baseUrl, e.g. `/reset-password`. */
  path: string;
  expiryNote: string;
}

/**
 * Shared renderer for the two account emails. The ONLY dynamic value in the
 * body is `link` (baseUrl origin + static path + base64url token), none of
 * whose parts contain HTML-special or quote characters, so no escaping is
 * needed and the html/text links stay byte-identical. The raw token is placed
 * exactly once — in the anchor `href` (html) and as the plain URL (text); the
 * visible anchor text is a label, never the URL, so the token never repeats.
 */
function renderAccountEmail(rawToken: string, baseUrl: string, content: AccountEmailContent): {
  html: string;
  text: string;
} {
  // Trim a trailing slash so a baseUrl like "https://host/" can't yield
  // "https://host//reset-password" (mirrors postOutcomeEmail's defensive trim).
  const link = `${appLinkBase(baseUrl)}${content.path}#${rawToken}`;

  const html = [
    "<div>",
    `<h1>${content.heading}</h1>`,
    `<p>${content.intro}</p>`,
    `<p><a href="${link}">${content.actionLabel}</a></p>`,
    `<p style="color:#888888;font-size:12px;">${content.expiryNote}</p>`,
    "</div>",
  ].join("");

  const text = [
    content.heading,
    "",
    content.intro,
    "",
    link,
    "",
    content.expiryNote,
    "",
    "— Vibe Socials",
  ].join("\n");

  return { html, text };
}

/** Password-reset email. Subject/copy are sentence case (UI copy convention). */
export function buildPasswordResetEmail(opts: BuildAccountEmailOptions): AccountEmail {
  const subject = "Reset your Vibe Socials password";
  const { html, text } = renderAccountEmail(opts.rawToken, opts.baseUrl, {
    heading: "Reset your password",
    intro:
      "We received a request to reset the password for your Vibe Socials account. Use the link below to choose a new password.",
    actionLabel: "Reset your password",
    path: "/reset-password",
    expiryNote:
      "This link expires in 60 minutes. If you asked more than once, only the link in the newest email works. If you didn't request a password reset, you can safely ignore this email — your password won't change.",
  });
  return { subject, html, text };
}

/** Email-verification email. Subject/copy are sentence case. */
export function buildVerifyEmail(opts: BuildAccountEmailOptions): AccountEmail {
  const subject = "Verify your email address";
  const { html, text } = renderAccountEmail(opts.rawToken, opts.baseUrl, {
    heading: "Verify your email address",
    intro: "Confirm this email address to finish setting up your Vibe Socials account.",
    actionLabel: "Verify your email address",
    path: "/verify-email",
    expiryNote:
      "This link expires in 7 days. If you asked more than once, only the link in the newest email works. If you didn't create a Vibe Socials account, you can safely ignore this email.",
  });
  return { subject, html, text };
}

/**
 * R5 new-customer L4: sent to the NEW address when a signed-in person asks to
 * change their sign-in email. Following the link makes the change.
 */
export function buildEmailChangeEmail(opts: BuildAccountEmailOptions): AccountEmail {
  const subject = "Confirm your new Vibe Socials email";
  const { html, text } = renderAccountEmail(opts.rawToken, opts.baseUrl, {
    heading: "Confirm your new email address",
    intro:
      "Someone signed in to Vibe Socials asked to use this address to sign in from now on. Use the link below to confirm it, and the change is made.",
    actionLabel: "Use this email address",
    path: "/verify-email/new-address",
    expiryNote:
      "This link expires in 24 hours. If you asked more than once, only the link in the newest email works. If you didn't ask for this, ignore this email: nothing changes.",
  });
  return { subject, html, text };
}

const HTML_ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

/**
 * R5 new-customer L4: sent to the OLD address once the change is made, so the
 * owner of that mailbox learns of it and can take the account back with the
 * one-use undo link (api/auth/change-email/undo; its raw token appears once,
 * in a URL fragment, like the other account links). The new address is the
 * person's own input, so the HTML escapes it.
 */
export function buildEmailChangedNoticeEmail(opts: {
  newEmail: string;
  rawUndoToken: string;
  baseUrl: string;
}): AccountEmail {
  const subject = "Your Vibe Socials sign-in email was changed";
  const heading = "Your sign-in email was changed";
  const link = `${appLinkBase(opts.baseUrl)}/verify-email/undo#${opts.rawUndoToken}`;
  const intro = (address: string) =>
    `Your Vibe Socials account now signs in with ${address}, and every device was signed out. If you did this, there is nothing else to do.`;
  const ifNotYou =
    "If it was not you, use the link below to put this address back. It works once, for 72 hours, and signs out every device; then reset your password.";
  const help = `If the link no longer works, write to ${SUPPORT_EMAIL} and we'll help you get the account back.`;
  const escaped = opts.newEmail.replace(/[&<>"']/g, (char) => HTML_ESCAPES[char]);
  const html = [
    "<div>",
    `<h1>${heading}</h1>`,
    `<p>${intro(escaped)}</p>`,
    `<p>${ifNotYou}</p>`,
    `<p><a href="${link}">This wasn&#39;t me: undo the change</a></p>`,
    `<p>${help}</p>`,
    "</div>",
  ].join("");
  const text = [heading, "", intro(opts.newEmail), "", ifNotYou, "", link, "", help, "", "— Vibe Socials"].join("\n");
  return { subject, html, text };
}

/**
 * Renders a short notice with no link token. `paragraphs` are fixed copy plus
 * our own origin and support address, none of which hold HTML-special
 * characters, so no escaping is needed.
 */
function renderNoticeEmail(heading: string, paragraphs: string[]): { html: string; text: string } {
  const html = ["<div>", `<h1>${heading}</h1>`, ...paragraphs.map((p) => `<p>${p}</p>`), "</div>"].join("");
  const text = [heading, "", ...paragraphs.flatMap((p) => [p, ""]), "— Vibe Socials"].join("\n");
  return { html, text };
}

/** Sent after a signed-in user changes their password in Settings. */
export function buildPasswordChangedEmail(opts: { baseUrl: string }): AccountEmail {
  // R18 new-customer L2: someone still signed in sees the notice on the sign-in
  // page, not its Forgot password link, so the email names that page itself.
  const forgotUrl = `${appLinkBase(opts.baseUrl)}/forgot-password`;
  const subject = "Your Vibe Socials password was changed";
  const { html, text } = renderNoticeEmail("Your password was changed", [
    "The password for your Vibe Socials account was just changed, and every device was signed out. If you did this, there is nothing else to do.",
    `If it was not you, set a new password on the Forgot password page (${forgotUrl}), and write to ${SUPPORT_EMAIL}.`,
  ]);
  return { subject, html, text };
}

/** Sent after a user deletes their own account in Settings. */
export function buildAccountDeletedEmail(): AccountEmail {
  const subject = "Your Vibe Socials account was deleted";
  const { html, text } = renderNoticeEmail("Your account was deleted", [
    "Your Vibe Socials account has been deleted, along with the workspaces only you used and their files.",
    "Platform accounts you connected keep any access they granted until you remove it on each platform.",
    `If you did not do this, write to ${SUPPORT_EMAIL}.`,
  ]);
  return { subject, html, text };
}

/**
 * R85-A: what an account email is, which decides its caps. The aim is that a
 * stranger can't flood an address, and never that the account holder can't
 * reach their own account.
 *  - "notice": about something the signed-in holder did to their own account
 *    (password changed, email changed to the old address, account deleted, the
 *    undo's reset link). Never capped and never counted here; the day of all
 *    email (emailAllowance.ts) counts it but never holds it (R100-I).
 *  - "password-reset": one per address per 2 minutes, 5 a UTC day (and the
 *    route's own per-address and per-network limits), and at most half the
 *    service's day (red team 2026-12-24). Past the 5 one still
 *    goes when the holder has no live reset link (fix round 2), so a flood
 *    never leaves them without a working link for longer than one lifetime.
 *  - "verify": sign-up verification and resend, 3 a UTC day per address (a
 *    stranger can register with someone else's address).
 *  - "email-change": the confirmation link to a new address, 5 a UTC day.
 * Every kind but "notice" also counts in the service's day, accountEmailsPerDay(),
 * and first in the asking network's share of it, ACCOUNT_EMAILS_PER_NETWORK_PER_DAY.
 */
export type AccountEmailKind = "notice" | "password-reset" | "verify" | "email-change";

/** R85-A: the account emails of each capped kind one address may be sent in a UTC day. */
export const ACCOUNT_EMAILS_PER_RECIPIENT_PER_DAY: Record<Exclude<AccountEmailKind, "notice">, number> = {
  // Red team 2026-12-24: 5, not 20, so a few addresses cannot spend the
  // service's day on resets. Past it a reset still goes to a holder with no
  // live reset link (accountEmailAllowed).
  "password-reset": 5,
  verify: 3,
  "email-change": 5,
};

/**
 * Red team follow-up 2026-12-24: the account emails one network (IP address)
 * may ask for in a UTC day, all capped kinds together, so one network with 8
 * addresses can't use every reset (30) or every account email (60) the service
 * sends. 15 leaves an office or a school behind one IP room for a day of
 * sign-ups and resets, and is a quarter of the default day. A try counts even
 * when a later cap stops its email.
 */
export const ACCOUNT_EMAILS_PER_NETWORK_PER_DAY = 15;

/** R85-A: the shortest gap between two password-reset emails to one address. */
export const PASSWORD_RESET_GAP_MS = 2 * 60 * 1000;

/** R85-A: what the caller can tell deliverAccountEmail. */
export type DeliverAccountEmailOptions = {
  /**
   * The asking network's IP address: counts the email in its daily share. Left
   * out by a route that called accountEmailNetworkAllowed itself.
   */
  ip?: string;
  /** password-reset: whether the holder has an unused, unexpired reset link besides this one. */
  hasLiveResetLink?: () => Promise<boolean>;
  /**
   * Called when a cap stopped the email: the 2-minute reset gap, the address's
   * day for this kind, the network's day, or the service's day (of account emails, or of all
   * email). A route whose answer depends on which (resend-verification) reads
   * it; the others need not.
   */
  onSkipped?: (reason: AccountEmailSkipReason) => void;
  /**
   * R100-I: Resend's idempotency key, for a caller that tries one email again
   * (the change-email confirm route's notice): a try whose answer was lost
   * cannot make a second copy. Unique to the event, never to the person.
   */
  idempotencyKey?: string;
};

/** R85-A: which cap stopped an account email. */
export type AccountEmailSkipReason = "gap" | "recipient-day" | "network-day" | "service-day";

/**
 * R85-A fix round 2: a true 2-minute gap. One row per address holds when its
 * gap ends; a request claims it only when that moment has passed (one
 * conditional update, or a create when there is no row; a unique clash means
 * another request holds it). A store that fails lets the email go.
 */
async function claimResetGap(addressKey: string, now: Date): Promise<boolean> {
  const key = `email-gap:password-reset:${addressKey}`;
  const expiresAt = new Date(now.getTime() + PASSWORD_RESET_GAP_MS);
  try {
    const claimed = await prisma.rateLimitEntry.updateMany({
      where: { key, expiresAt: { lte: now } },
      data: { count: 1, expiresAt },
    });
    if (claimed.count > 0) return true;
    await prisma.rateLimitEntry.create({ data: { key, count: 1, expiresAt } });
    return true;
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === "P2002") return false;
    console.error("[Account] Reset gap store error, failing open", error);
    return true;
  }
}

/** R85-A fix round 2: past the day's resets, whether the holder has no live link (a failed look counts as live). */
async function holderHasNoLiveResetLink(options: DeliverAccountEmailOptions): Promise<boolean> {
  if (!options.hasLiveResetLink) return false;
  try {
    return !(await options.hasLiveResetLink());
  } catch (error) {
    logger.warn("[Account] Couldn't tell whether a reset link is live; past the day's resets nothing goes", {
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

/**
 * Red team follow-up 2026-12-24: counts one account email against the network's
 * share of the UTC day and says whether it is within it. For a route that must
 * ask before it looks an address up (change-email), so its refusal is the same
 * for a taken address and a free one; that route then leaves `ip` out of
 * deliverAccountEmail, or the email counts twice. Only a keyed hash of the IP
 * is stored. A store that can't count lets the email go.
 */
export async function accountEmailNetworkAllowed(ip: string): Promise<boolean> {
  const now = new Date();
  const network = await consumeFixedWindow({
    key: `account-emails-ip:${limitKeyHash(ip)}:${utcDayKey(now)}`,
    limit: ACCOUNT_EMAILS_PER_NETWORK_PER_DAY,
    resetAt: utcDayRange(now).end,
  });
  if (!network.allowed) logger.warn("[Account] Account email skipped: this network has had today's account emails");
  return network.allowed;
}

/**
 * R85-A: whether one more capped account email may go now. The recipient's
 * limits are checked first, so a flooded address spends none of the service's
 * day. A store that can't count lets the email go, as the product limits do.
 */
async function accountEmailAllowed(
  to: string,
  kind: Exclude<AccountEmailKind, "notice">,
  options: DeliverAccountEmailOptions,
): Promise<boolean> {
  const now = new Date();
  const day = utcDayKey(now);
  const resetAt = utcDayRange(now).end;
  // R109-C: the per-address rows are keyed by a keyed hash of the normalised
  // address (lib/emailLimitKey.ts), so none holds the address.
  const addressKey = emailLimitKey(to);
  // Red team follow-up 2026-12-24: before the address's own limits, so a
  // network past its share can't hold someone else's address in the reset gap
  // or use up its day with emails that never go.
  if (options.ip && !(await accountEmailNetworkAllowed(options.ip))) {
    options.onSkipped?.("network-day");
    return false;
  }
  if (kind === "password-reset") {
    if (!(await claimResetGap(addressKey, now))) {
      logger.warn("[Account] Account email skipped: one went to this address within 2 minutes", { kind });
      options.onSkipped?.("gap");
      return false;
    }
  }
  const recipient = await consumeFixedWindow({
    key: `email-to:${kind}:${addressKey}:${day}`,
    limit: ACCOUNT_EMAILS_PER_RECIPIENT_PER_DAY[kind],
    resetAt,
  });
  const pastCapButNoLiveLink = !recipient.allowed && kind === "password-reset" && (await holderHasNoLiveResetLink(options));
  if (!recipient.allowed && !pastCapButNoLiveLink) {
    logger.warn("[Account] Account email skipped: this address has had today's emails of this kind", { kind });
    options.onSkipped?.("recipient-day");
    return false;
  }
  const serviceLimit = accountEmailsPerDay();
  // Red team 2026-12-24: anyone can ask for resets to their own addresses, so
  // resets never take more than half the day: a flood of them cannot stop
  // sign-up confirmations on its own.
  if (kind === "password-reset") {
    const resetLimit = Math.floor(serviceLimit / 2);
    const resets = await consumeFixedWindow({ key: `account-emails:password-reset:${day}`, limit: resetLimit, resetAt });
    if (!resets.allowed) {
      logger.warn("[Account] Account email skipped: password resets have had their half of today's account emails", {
        kind,
        limit: resetLimit,
      });
      options.onSkipped?.("service-day");
      await notifyOperatorAfterResponse("email-cap", "Password reset emails stopped for today", [
        `Vibe Socials has sent ${resetLimit} password reset emails today (UTC), half of the ${serviceLimit} account emails a day, so the other half stays for sign-up confirmations.`,
        "Further resets are skipped until 00:00 UTC. Many resets at once can be abuse: look at the newest accounts in /admin. To allow more, raise LIMIT_ACCOUNT_EMAILS_PER_DAY within Resend's daily quota.",
      ]);
      return false;
    }
  }
  const service = await consumeFixedWindow({ key: `account-emails:${day}`, limit: serviceLimit, resetAt });
  if (!service.allowed) {
    logger.warn("[Account] Account email skipped: the service has sent today's account emails", { kind, limit: serviceLimit });
    options.onSkipped?.("service-day");
    await notifyOperatorAfterResponse("email-cap", "Account emails stopped for today", [
      `Vibe Socials has sent ${serviceLimit} account emails today (UTC): sign-up verifications, password resets and email-change confirmations.`,
      "Those are skipped until 00:00 UTC. Security notices to account holders still go. Post results, approvals and digests go until the day's email reaches 80% of EMAIL_DAILY_LIMIT.",
      "Many sign-ups at once can be abuse: look at the newest accounts in /admin. To allow more, raise LIMIT_ACCOUNT_EMAILS_PER_DAY within Resend's daily quota.",
    ]);
    return false;
  }
  return true;
}

/**
 * Fail-safe account-email transport. Fully env-gated: with no `RESEND_API_KEY`
 * set (the default today) this is a complete no-op that counts nothing and
 * makes no network call, returning `false`. The send is sendEmailOutcome's
 * (email.ts), which never throws without throwOnRetryable and never logs the
 * recipient. Returns `true` only when Resend accepted the send, so callers can
 * log/observe delivery without ever branching their user-facing response on it
 * (SEC-1: no existence oracle).
 */
export async function deliverAccountEmail(
  to: string,
  email: AccountEmail,
  kind: AccountEmailKind,
  options: DeliverAccountEmailOptions = {},
): Promise<boolean> {
  if (!process.env.RESEND_API_KEY) {
    console.log(
      "[Account] RESEND_API_KEY not set — account emails are disabled; skipping send.",
    );
    return false;
  }

  if (kind !== "notice" && !(await accountEmailAllowed(to, kind, options))) return false;

  const message = { to, subject: email.subject, html: email.html, text: email.text };
  // R100-I: a security notice is never held by the service's day (emailAllowance.ts
  // SECURITY_NOTICE_EMAIL_LABEL), and still counts in it.
  if (kind === "notice") {
    return (await sendEmailOutcome(message, { label: "security-notice", idempotencyKey: options.idempotencyKey })).sent;
  }
  // Every other account email is essential in the service's day. Held by it
  // reads as the service's day, so the routes say "after midnight UTC".
  const outcome = await sendEmailOutcome(message, {
    label: "account-email",
    onHeld: () => options.onSkipped?.("service-day"),
  });
  return outcome.sent;
}
