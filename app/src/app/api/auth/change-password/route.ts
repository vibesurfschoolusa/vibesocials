import bcrypt from "bcryptjs";
import { NextResponse } from "next/server";

import { buildPasswordChangedEmail, deliverAccountEmail } from "@/lib/accountEmails";
import { getCurrentUser } from "@/lib/auth";
import { prisma } from "@/lib/db";
import { invalidJsonBodyResponse, readJsonObject } from "@/lib/http";
import { logger } from "@/lib/logger";
import { checkRateLimit } from "@/lib/rateLimit";
import { tooManyTriesResponse } from "@/lib/tooManyTries";
import { limitUncheckedResponse } from "@/lib/limitUnchecked";
import { newPasswordProblem, sameToBcrypt } from "@/lib/passwordRule";
import { signedOutResponse } from "@/lib/signedOutResponse";

import { dailyNoticeAllowed } from "@/server/notifications/dailyNoticeCap";

/**
 * POST /api/auth/change-password { currentPassword, newPassword }
 *
 * A signed-in user changes their own password. The write bumps
 * User.sessionVersion in the same transaction (as reset-password does), which
 * signs out every session, this one included.
 *
 * Red team follow-up 2026-12-24: the write applies only while the session and
 * password are still those checked here, so a request held open past a reset
 * can't set its own password over the new one; it gets the signed-out answer.
 *
 * The limiter fails closed: it guards a password check, and an unlimited
 * guess rate during a store outage is worse than a 429.
 */
export async function POST(request: Request) {
  const user = await getCurrentUser();
  if (!user) {
    return signedOutResponse();
  }

  const rateLimit = await checkRateLimit({
    userId: user.id,
    route: "auth/change-password",
    limit: 5,
    windowMs: 15 * 60 * 1000,
    failClosed: true,
  });
  if (rateLimit.unavailable) return limitUncheckedResponse();
  if (!rateLimit.allowed) {
    return tooManyTriesResponse(rateLimit);
  }

  const body = await readJsonObject(request);
  if (!body) {
    return invalidJsonBodyResponse();
  }
  const { currentPassword, newPassword } = body;

  if (!user.passwordHash) {
    return NextResponse.json(
      { error: "You sign in with Google, so this account has no password to change." },
      { status: 400 },
    );
  }

  // Same rule as register and reset-password.
  const passwordProblem = newPasswordProblem(newPassword);
  if (passwordProblem) {
    return NextResponse.json({ error: passwordProblem }, { status: 400 });
  }

  if (
    typeof currentPassword !== "string" ||
    !(await bcrypt.compare(currentPassword, user.passwordHash))
  ) {
    return NextResponse.json({ error: "Your current password is not correct." }, { status: 400 });
  }

  // bcrypt reads only the first 72 bytes, so an edit past them changes nothing.
  if (sameToBcrypt(newPassword as string, currentPassword)) {
    return NextResponse.json(
      { error: "Your new password must be different from your current one." },
      { status: 400 },
    );
  }

  try {
    const passwordHash = await bcrypt.hash(newPassword as string, 10);
    const changed = await prisma.$transaction(async (tx) => {
      const { count } = await tx.user.updateMany({
        where: { id: user.id, sessionVersion: user.sessionVersion, passwordHash: user.passwordHash },
        data: { passwordHash, sessionVersion: { increment: 1 } },
      });
      if (count === 0) return false;
      // R6-security L2: an email-change link asked for before now may be the
      // work of whoever the new password locks out.
      await tx.emailChangeRequest.deleteMany({ where: { userId: user.id, usedAt: null } });
      // R109 tokens: so is a reset link sent before now, which would otherwise
      // set a new password over this one for up to an hour.
      await tx.accountToken.deleteMany({ where: { userId: user.id, type: "password_reset", usedAt: null } });
      return true;
    });
    if (!changed) return signedOutResponse();
  } catch (error) {
    logger.error("[POST /api/auth/change-password] Unexpected error", { error });
    return NextResponse.json({ error: "Could not change your password. Try again." }, { status: 500 });
  }

  // Best-effort: deliverAccountEmail logs and returns false on any failure.
  if (await dailyNoticeAllowed("password-changed", user.email)) {
    await deliverAccountEmail(
      user.email,
      buildPasswordChangedEmail({ baseUrl: process.env.NEXTAUTH_URL ?? "" }),
      "notice",
    );
  }

  return NextResponse.json({ ok: true }, { status: 200 });
}
