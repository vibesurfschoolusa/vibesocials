import { after, NextResponse } from "next/server";

import { buildEmailChangedNoticeEmail, deliverAccountEmail } from "@/lib/accountEmails";
import { generateAccountToken, hashAccountToken } from "@/lib/accountToken";
import { getCurrentUser } from "@/lib/auth";
import { prisma } from "@/lib/db";
import { addressHeldSentence, emailChangeLockedSentence } from "@/lib/displayDate";
import { invalidJsonBodyResponse, readJsonObject } from "@/lib/http";
import { logger } from "@/lib/logger";
import { emailChangeEndsOperator, emailChangeMakesOperator } from "@/lib/operator";
import { checkRateLimit } from "@/lib/rateLimit";
import { tooManyTriesResponse } from "@/lib/tooManyTries";
import { limitUncheckedResponse } from "@/lib/limitUnchecked";
import { accountUndoWindowUntil, addressHeldUntil } from "@/server/auth/undoWindow";
import { followEmailChangeInStripe } from "@/server/billing/customerEmail";
import { notifyOperatorAfterResponse } from "@/server/notifications/operatorNotice";

/**
 * How long the old mailbox's "This wasn't me: undo" link works: long enough
 * to notice the email over a weekend, short enough that a lost or hacked old
 * mailbox can't take the account back for long. There is no way to turn it
 * off: whoever changed the email knows the password, so a switch would only
 * help a hijacker.
 */
const UNDO_TTL_MS = 72 * 60 * 60 * 1000;

/**
 * R100-I: the notice to the old address carries the only undo link, so a send
 * that did not go is tried twice more after this pause (a Resend blip passes);
 * a notice that still did not go is an error the operator is told of.
 */
const NOTICE_TRIES = 3;
const NOTICE_RETRY_PAUSE_MS = 300;

/** Sends the old address's notice, up to NOTICE_TRIES times; whether one went. */
async function deliverChangedNotice(send: () => Promise<boolean>): Promise<boolean> {
  for (let attempt = 1; attempt <= NOTICE_TRIES; attempt += 1) {
    if (await send()) return true;
    if (attempt < NOTICE_TRIES) await new Promise((resolve) => setTimeout(resolve, NOTICE_RETRY_PAUSE_MS));
  }
  return false;
}

const RATE_LIMIT = { route: "auth/change-email-confirm", limit: 10, windowMs: 15 * 60 * 1000 } as const;

// R29 OO1 (security L2): the change's row is cleared soon after a confirmed
// change (server/auth/undoWindow.ts), so a link not found may be one already
// used: the answer claims neither, and `reason` gives the page a neutral title.
const deadLinkResponse = () =>
  NextResponse.json(
    {
      error:
        "This link has expired or was already used. If you asked for the change more than once, open the newest email. If you already confirmed the change, sign in with the new address. If not, ask for the change again in Settings, Account.",
      reason: "not_valid",
    },
    { status: 400 },
  );

// R6-pages L1: about the link, since whoever opens it again most likely just used it.
const usedLinkResponse = () =>
  NextResponse.json(
    { error: "This link was already used. If you just confirmed it, your email has changed.", used: true },
    { status: 400 },
  );

// Red team 2026-12-24: said only here, to the address's own mailbox. The
// request route answers as usual, so it never tells which addresses are listed.
const operatorAddressResponse = () =>
  NextResponse.json(
    {
      error:
        "This address can open Vibe Socials' admin pages, so another account can't move to it. Nothing was changed. If you didn't ask for this change, ignore the email. To use this address, sign up with it, then set a password with Forgot password.",
      reason: "operator_address",
    },
    { status: 403 },
  );

type Outcome = { kind: "changed" } | { kind: "used" } | { kind: "locked"; until: Date } | { kind: "held"; until: Date };

/**
 * POST /api/auth/change-email/confirm { token } (R5 new-customer L4)
 *
 * The link sent to the new address lands on /verify-email/new-address, which
 * posts its token here. Anonymous: the link may be opened in another browser.
 * The token is single-use, claimed atomically like the verify and reset links.
 *
 * The change is handled like a password change: every session is signed out
 * (sessionVersion), and unused reset and verify links, which went to the old
 * mailbox, stop working. Following the link proves the new mailbox, so the
 * email counts as verified. A Google link was made by the old address, so it
 * is cleared. The old address is told, so its owner learns of a change they
 * did not make, with a one-use undo link (./undo) that works for 72 hours;
 * only an address that was confirmed, though (R7-new-customer H1).
 *
 * The page posts here only when the person presses its button, never on
 * load, so a mail scanner opening the link changes nothing. `viewer` says
 * whether this browser is signed in to the account that changed (the page
 * then signs it out), to another account (left signed in, and told only that
 * the change was made), or to none.
 *
 * R6-security M1: nothing may leave an open undo window (./undo) without an
 * address to put back. So the change is refused while this account's last
 * change can still be undone (the request route refuses that too; this
 * covers a link asked for before it), and when the new address is another
 * account's previous one that its undo may still restore. Both are read in
 * the transaction that makes the change.
 */
export async function POST(request: Request) {
  const ip = (request.headers.get("x-forwarded-for") ?? "unknown").split(",")[0].trim() || "unknown";
  const rateLimit = await checkRateLimit({ userId: `ip:${ip}`, ...RATE_LIMIT, failClosed: true });
  if (rateLimit.unavailable) return limitUncheckedResponse();
  // R43 security L3: a fixed window, so the refusal names the wait it has left.
  if (!rateLimit.allowed) return tooManyTriesResponse(rateLimit);

  const body = await readJsonObject(request);
  if (!body) {
    return invalidJsonBodyResponse();
  }
  const { token } = body;
  if (typeof token !== "string" || token.length === 0) {
    return deadLinkResponse();
  }

  const tokenHash = hashAccountToken(token);
  const now = new Date();
  const undo = generateAccountToken();
  try {
    const caller = await getCurrentUser();
    const record = await prisma.emailChangeRequest.findUnique({
      where: { tokenHash },
      include: { user: { select: { email: true, emailVerifiedAt: true, googleLinkedAt: true } } },
    });
    if (record?.usedAt) {
      return usedLinkResponse();
    }
    if (!record || record.expiresAt <= now) {
      return deadLinkResponse();
    }
    if (emailChangeMakesOperator(record.user, record.newEmail)) {
      return operatorAddressResponse();
    }

    // R7-new-customer H1: only a confirmed address may undo. One never
    // confirmed (a mistyped sign-up address fixed here) may belong to a
    // stranger, whom an undo would hand the account. Confirmed as everywhere
    // else (lib/workspaceStatus.ts): verified, or linked to Google.
    const previousConfirmed = record.user.emailVerifiedAt !== null || record.user.googleLinkedAt !== null;
    const outcome = await prisma.$transaction(async (tx): Promise<Outcome> => {
      const lockedUntil = await accountUndoWindowUntil(tx, record.userId, now);
      if (lockedUntil) return { kind: "locked", until: lockedUntil };
      const heldUntil = await addressHeldUntil(tx, record.newEmail, now);
      if (heldUntil) return { kind: "held", until: heldUntil };

      const { count } = await tx.emailChangeRequest.updateMany({
        where: { tokenHash, usedAt: null, expiresAt: { gt: now } },
        data: previousConfirmed
          ? {
              usedAt: now,
              previousEmail: record.user.email,
              undoTokenHash: undo.hash,
              undoExpiresAt: new Date(now.getTime() + UNDO_TTL_MS),
            }
          : // No window: the account may change again or be deleted at once.
            { usedAt: now, previousEmailUnverified: true },
      });
      // The same `now` as the read above, so the link can't have expired
      // since: it was used in the meantime.
      if (count === 0) return { kind: "used" };
      await tx.user.update({
        where: { id: record.userId },
        data: {
          email: record.newEmail,
          emailVerifiedAt: now,
          googleLinkedAt: null,
          sessionVersion: { increment: 1 },
        },
      });
      await tx.accountToken.deleteMany({ where: { userId: record.userId, usedAt: null } });
      await tx.emailChangeRequest.deleteMany({ where: { userId: record.userId, usedAt: null } });
      return { kind: "changed" };
    });
    if (outcome.kind === "used") {
      return usedLinkResponse();
    }
    // `reason` and `until` let the page write the sentence again with the
    // date in the viewer's time zone (verify-email/new-address).
    if (outcome.kind === "locked" || outcome.kind === "held") {
      const sentence = outcome.kind === "locked" ? emailChangeLockedSentence : addressHeldSentence;
      return NextResponse.json(
        { error: sentence(outcome.until), reason: outcome.kind, until: outcome.until.toISOString() },
        { status: 409 },
      );
    }

    // deliverAccountEmail logs and returns false on any failure; the change
    // is made either way. An unconfirmed previous address is told nothing:
    // the notice would name the new address to whoever owns that mailbox.
    if (previousConfirmed) {
      const notice = buildEmailChangedNoticeEmail({
        newEmail: record.newEmail,
        rawUndoToken: undo.raw,
        baseUrl: process.env.NEXTAUTH_URL ?? "",
      });
      // One key for every try (the change's own id): a try whose answer was lost can't make a second copy.
      const idempotencyKey = `security-notice/email-changed/${record.id}`;
      if (!(await deliverChangedNotice(() => deliverAccountEmail(record.user.email, notice, "notice", { idempotencyKey })))) {
        // The user id only: never an address.
        logger.error("[POST /api/auth/change-email/confirm] The old address's notice was not sent", {
          userId: record.userId,
          tries: NOTICE_TRIES,
        });
        await notifyOperatorAfterResponse("security-notice-failed", "An email-change notice to the old address was not sent", [
          `User: ${record.userId}. The sign-in email was changed, and the notice to the previous address, which holds the only undo link, did not go after ${NOTICE_TRIES} tries.`,
          "Check Resend (the key, the day's quota, the sending domain) and the Vercel logs for this route at this time. If someone writes to the support address that their sign-in email was changed without them, this user id is the account to check first.",
        ]);
      }
    }
    // R118-P item 4: an operator who moved to an address not in ADMIN_EMAILS
    // is an operator no more, and their workspaces fall under the free limits.
    // The ADMIN_EMAILS addresses (the old one among them) are told; the user
    // id only, never an address.
    if (emailChangeEndsOperator(record.user, record.newEmail)) {
      await notifyOperatorAfterResponse(
        "operator-email-changed",
        "An operator's sign-in email changed to an address not in ADMIN_EMAILS",
        [
          `User: ${record.userId}. This operator confirmed a change of sign-in email to an address that is not in ADMIN_EMAILS, so the account is no longer an operator: it can't open /admin, and the workspaces it owns that aren't marked Exempt fall under the free limits.`,
          "If the change was meant, add the account's new sign-in address to ADMIN_EMAILS in Vercel and redeploy production. If it wasn't, the previous address has an email with an undo link that works for 72 hours.",
        ],
      );
    }
    // After the answer is sent, never on its path: Stripe can be slow or
    // down, and the change is already made. It logs and never throws; the
    // catch is for a surprise.
    const change = { userId: record.userId, from: record.user.email, to: record.newEmail };
    after(() =>
      followEmailChangeInStripe(change).catch((error: unknown) =>
        logger.error("[POST /api/auth/change-email/confirm] Stripe follow-up failed", { error }),
      ),
    );

    if (caller && caller.id !== record.userId) {
      return NextResponse.json({ ok: true, viewer: "other_account" }, { status: 200 });
    }
    return NextResponse.json(
      { ok: true, viewer: caller ? "this_account" : "signed_out", email: record.newEmail },
      { status: 200 },
    );
  } catch (error) {
    // User.email is unique: another account registered the address after the
    // link was sent. The transaction rolled back, so the link still works.
    const code = error && typeof error === "object" && "code" in error ? String(error.code) : "";
    if (code === "P2002") {
      return NextResponse.json(
        {
          error:
            "Another Vibe Socials account now signs in with this address, so your email is unchanged. To use another address, ask for the change again in Settings, Account.",
        },
        { status: 409 },
      );
    }
    logger.error("[POST /api/auth/change-email/confirm] Unexpected error", { error });
    return NextResponse.json(
      { error: "Something went wrong on our side. Your email is unchanged, and this link still works. Please try again in a minute." },
      { status: 500 },
    );
  }
}
