import bcrypt from "bcryptjs";
import { NextResponse } from "next/server";

import {
  accountEmailNetworkAllowed,
  buildEmailChangeEmail,
  deliverAccountEmail,
  type AccountEmailSkipReason,
} from "@/lib/accountEmails";
import { generateAccountToken } from "@/lib/accountToken";
import { getCurrentUser } from "@/lib/auth";
import { sessionGone } from "@/lib/currentAuthority";
import { prisma } from "@/lib/db";
import { emailChangeLockedSentence } from "@/lib/displayDate";
import { isEmailShaped, normalizeEmail } from "@/lib/email";
import { invalidJsonBodyResponse, readJsonObject } from "@/lib/http";
import { logger } from "@/lib/logger";
import { emailChangeEndsOperator, operatorEmailChangeWarning } from "@/lib/operator";
import { checkRateLimit } from "@/lib/rateLimit";
import { tooManyTriesResponse } from "@/lib/tooManyTries";
import { limitUncheckedResponse } from "@/lib/limitUnchecked";
import { accountUndoWindowUntil, addressHeldUntil, clearPassedUndoWindows } from "@/server/auth/undoWindow";
import { signedOutResponse } from "@/lib/signedOutResponse";

/** How long the confirmation link works. */
const EMAIL_CHANGE_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * R86-A: a daily cap stopped the confirmation email. Each lasts until 00:00
 * UTC, so neither says "in a few minutes".
 */
const DAY_CAP_SENTENCE: Partial<Record<AccountEmailSkipReason, string>> = {
  "recipient-day":
    "We've sent the most confirmation emails we can to that address today. Try again after midnight UTC. Your email is unchanged.",
  "service-day": "We can't send more confirmation emails today. Try again after midnight UTC. Your email is unchanged.",
};

/** Red team follow-up 2026-12-24: the network's share (lib/accountEmails.ts) also lasts until 00:00 UTC. */
const NETWORK_DAY_USED =
  "People on this network have asked for the most account emails we send in a day. Your email is unchanged. Try again from another network, or after midnight UTC.";

const RATE_LIMIT = { route: "auth/change-email", limit: 5, windowMs: 60 * 60 * 1000 } as const;
/** R85-A: one network with many accounts can't send link after link to strangers' addresses. */
const IP_RATE_LIMIT = { route: "auth/change-email-ip", limit: 10, windowMs: 60 * 60 * 1000 } as const;

/**
 * POST /api/auth/change-email { newEmail, currentPassword } (R5 new-customer L4)
 *
 * A signed-in person asks to sign in with another address. Nothing changes
 * yet: a link goes to the new address, and following it makes the change
 * (./confirm). The current password is asked so a session left open on
 * another computer can't move the account to someone else's mailbox.
 *
 * No email-existence oracle, like registration: when another account already
 * uses the address the answer is the same 200 and no email is sent. The
 * screen says so ("if no other account uses it").
 *
 * While the previous address can still undo the last change (./undo), a new
 * change is refused, and an address another account's undo may put back
 * counts as taken (R6-security M1, server/auth/undoWindow.ts): either would
 * leave the undo nothing to put back.
 *
 * The limiter fails closed: it guards a password check.
 *
 * R118-P item 4: an operator asking to move to an address not in
 * ADMIN_EMAILS gets `operatorWarning` with the 200, whether or not a link
 * went (so it tells nothing about the address), for the form to show before
 * the link is opened.
 */
export async function POST(request: Request) {
  const user = await getCurrentUser();
  if (!user) {
    return signedOutResponse();
  }

  const rateLimit = await checkRateLimit({ userId: user.id, ...RATE_LIMIT, failClosed: true });
  if (rateLimit.unavailable) return limitUncheckedResponse();
  // R43 security L3: a fixed window, so the refusal names the wait it has left.
  if (!rateLimit.allowed) return tooManyTriesResponse(rateLimit);
  const ip = (request.headers.get("x-forwarded-for") ?? "unknown").split(",")[0].trim() || "unknown";
  const ipLimit = await checkRateLimit({ userId: `ip:${ip}`, ...IP_RATE_LIMIT, failClosed: true });
  if (ipLimit.unavailable) return limitUncheckedResponse();
  if (!ipLimit.allowed) return tooManyTriesResponse(ipLimit);

  const body = await readJsonObject(request);
  if (!body) {
    return invalidJsonBodyResponse();
  }
  const { newEmail: rawEmail, currentPassword } = body;

  if (!user.passwordHash) {
    return NextResponse.json(
      {
        // R18 new-customer L2: the sign-in page shows a signed-in person the
        // notice, not its Forgot password link, so the page itself is named.
        error:
          "You sign in with Google, so your sign-in email is your Google account's address. To use another address, set a password at /forgot-password, then change it here.",
      },
      { status: 400 },
    );
  }

  if (typeof rawEmail !== "string" || !isEmailShaped(rawEmail.trim())) {
    return NextResponse.json({ error: "Enter a valid email address." }, { status: 400 });
  }
  const newEmail = normalizeEmail(rawEmail);
  if (newEmail === user.email) {
    return NextResponse.json({ error: "That is already your sign-in email." }, { status: 400 });
  }
  const accepted = emailChangeEndsOperator(user, newEmail)
    ? { ok: true, operatorWarning: operatorEmailChangeWarning(newEmail) }
    : { ok: true };

  if (typeof currentPassword !== "string" || !(await bcrypt.compare(currentPassword, user.passwordHash))) {
    return NextResponse.json({ error: "Your current password is not correct." }, { status: 400 });
  }

  if (!process.env.RESEND_API_KEY) {
    return NextResponse.json(
      { error: "Vibe Socials can't send email right now, so a new address can't be confirmed. Please try again later." },
      { status: 503 },
    );
  }

  try {
    const now = new Date();
    await clearPassedUndoWindows(prisma, now);
    const lockedUntil = await accountUndoWindowUntil(prisma, user.id, now);
    if (lockedUntil) {
      // `until` lets the form write the date in the viewer's time zone.
      return NextResponse.json(
        { error: emailChangeLockedSentence(lockedUntil), until: lockedUntil.toISOString() },
        { status: 409 },
      );
    }

    // Asked before the address is looked up, so the refusal is the same for a
    // taken address and a free one. The send below is not given the IP, or the
    // email would count twice.
    if (!(await accountEmailNetworkAllowed(ip))) {
      return NextResponse.json({ error: NETWORK_DAY_USED }, { status: 429 });
    }

    const taken =
      (await prisma.user.findUnique({ where: { email: newEmail }, select: { id: true } })) ||
      (await addressHeldUntil(prisma, newEmail, now));

    const { raw, hash } = generateAccountToken();
    // Red team follow-up 2026-12-24: a reset deletes the pending changes, so a
    // request held open past it must not add one. Read before `taken` is acted
    // on, so the answer tells nothing about the address.
    const created = await prisma.$transaction(async (tx) => {
      if (await sessionGone(tx, user)) return "signed_out" as const;
      if (taken) {
        // No email goes out, so none can be accepted: an earlier change to
        // another address is retired here too (R57 new-customer L1, below).
        await tx.emailChangeRequest.deleteMany({
          where: { userId: user.id, usedAt: null, newEmail: { not: newEmail } },
        });
        return "taken" as const;
      }
      return tx.emailChangeRequest.create({
        data: {
          userId: user.id,
          newEmail,
          tokenHash: hash,
          expiresAt: new Date(now.getTime() + EMAIL_CHANGE_TTL_MS),
        },
        select: { id: true, createdAt: true },
      });
    });
    if (created === "signed_out") return signedOutResponse();
    if (created === "taken") return NextResponse.json(accepted, { status: 200 });

    // Only the newest link works, as with the other account links. A pending
    // change to another address is retired now, whatever the send's result:
    // that address may be a typo this request corrects, and its link could
    // move the account to a stranger's mailbox (R57 new-customer L1). One to
    // this same address goes to the same mailbox, so it is retired only once
    // this email is accepted (R56 new-customer L1, as lib/accountToken.ts
    // issueAccountToken). Both by createdAt, so two requests at once can't
    // retire each other's.
    let delivered = false;
    let skippedFor = null as AccountEmailSkipReason | null;
    try {
      await prisma.emailChangeRequest.deleteMany({
        where: { userId: user.id, usedAt: null, newEmail: { not: newEmail }, createdAt: { lt: created.createdAt } },
      });
      delivered = await deliverAccountEmail(
        newEmail,
        buildEmailChangeEmail({ to: newEmail, rawToken: raw, baseUrl: process.env.NEXTAUTH_URL ?? "" }),
        "email-change",
        { onSkipped: (reason) => (skippedFor = reason) },
      );
    } finally {
      if (!delivered) {
        await prisma.emailChangeRequest.deleteMany({ where: { id: created.id, usedAt: null } });
      }
    }
    if (delivered) {
      await prisma.emailChangeRequest.deleteMany({
        where: { userId: user.id, usedAt: null, createdAt: { lt: created.createdAt } },
      });
    }
    const dayCap = skippedFor ? DAY_CAP_SENTENCE[skippedFor] : undefined;
    if (!delivered && dayCap) {
      return NextResponse.json({ error: dayCap }, { status: 429 });
    }
    if (!delivered) {
      return NextResponse.json(
        { error: "We couldn't send the confirmation email just now. Your email is unchanged. Please try again in a few minutes." },
        { status: 502 },
      );
    }

    return NextResponse.json(accepted, { status: 200 });
  } catch (error) {
    logger.error("[POST /api/auth/change-email] Unexpected error", { error });
    return NextResponse.json(
      { error: "We couldn't start the change just now. Your email is unchanged. Please try again in a minute." },
      { status: 500 },
    );
  }
}
