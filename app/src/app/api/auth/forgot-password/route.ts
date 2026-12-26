import { NextResponse } from "next/server";

import { accountEmailNetworkAllowed, buildPasswordResetEmail, deliverAccountEmail } from "@/lib/accountEmails";
import { hasLiveAccountToken, hashAccountToken, issueAccountToken } from "@/lib/accountToken";
import { prisma } from "@/lib/db";
import { isEmailShaped, normalizeEmail } from "@/lib/email";
import { emailLimitKey } from "@/lib/emailLimitKey";
import { RESET_NETWORK_DAY_USED_MESSAGE } from "@/lib/forgotPasswordOutcome";
import { invalidJsonBodyResponse, readJsonObject } from "@/lib/http";
import { logger } from "@/lib/logger";
import { checkRateLimit } from "@/lib/rateLimit";
import { tooManyTriesResponse } from "@/lib/tooManyTries";
import { limitUncheckedResponse } from "@/lib/limitUnchecked";

/**
 * POST /api/auth/reset-password's sibling — the request half of the password
 * reset flow (scale-readiness spec §A). Anonymous (no session): a user who
 * can't sign in asks for a reset link by email.
 *
 * SEC-1 — NO USER-EXISTENCE ORACLE. The response is byte-identical whether or
 * not an account exists for the address: the ONLY non-200 outcomes are a 400
 * for a malformed email (independent of existence) and a 429 when rate limited
 * or when the network has used its day's account emails, which every request
 * counts toward, with an account or without (Red team follow-up 2026-12-24).
 * A matched account additionally issues a token and sends an email, but that
 * extra work NEVER changes the status/body — even an issuance/delivery failure
 * is swallowed to a 200 (see the try/catch below). `deliverAccountEmail` is
 * itself fail-safe and returns a boolean we deliberately ignore.
 *
 * DOCUMENTED RESIDUAL: the matched path does strictly more DB work (token
 * issuance) than the unmatched path, so a determined attacker with a precise
 * clock could in principle distinguish the two by TIMING. This is an accepted
 * limitation — a timing side-channel is far weaker than a response oracle, and
 * the per-email (3/15min) + per-ip (10/15min) throttles below bound how much an
 * attacker can probe. The raw token is emailed exactly once, inside a URL
 * FRAGMENT, and only its sha256 hash is ever persisted.
 */

const EMAIL_RATE_LIMIT = { route: "auth/forgot", limit: 3, windowMs: 15 * 60 * 1000 } as const;
const IP_RATE_LIMIT = { route: "auth/forgot-ip", limit: 10, windowMs: 15 * 60 * 1000 } as const;

export async function POST(request: Request) {
  const body = await readJsonObject(request);
  if (!body) {
    return invalidJsonBodyResponse();
  }
  const email = body.email;

  // Validate BEFORE rate limiting so the per-email throttle key is well-formed.
  // A malformed email reveals nothing about account existence, so returning 400
  // here is not an oracle. The same rule as the register route (isEmailShaped).
  if (!isEmailShaped(email)) {
    return NextResponse.json({ error: "Enter a valid email address." }, { status: 400 });
  }

  // Rate limits FIRST, before any DB read. Per-email caps how often one address
  // can be targeted; per-ip caps enumeration across many addresses from one host.
  // The throttle key is normalized (trim + lowercase) so case rotation
  // ("User@x.com", "uSer@X.com", ...) can't mint fresh buckets for one mailbox
  // (review Important #1). R109-C: the row holds a keyed hash of that form,
  // never the address.
  const normalizedEmail = normalizeEmail(email);
  const rateLimitEmailKey = `email:${emailLimitKey(normalizedEmail)}`;
  const emailLimit = await checkRateLimit({
    userId: rateLimitEmailKey,
    ...EMAIL_RATE_LIMIT,
    failClosed: true,
  });
  if (emailLimit.unavailable) return limitUncheckedResponse();
  if (!emailLimit.allowed) {
    return tooManyTriesResponse(emailLimit);
  }

  const ip = (request.headers.get("x-forwarded-for") ?? "unknown").split(",")[0].trim() || "unknown";
  const ipLimit = await checkRateLimit({
    userId: `ip:${ip}`,
    ...IP_RATE_LIMIT,
    failClosed: true,
  });
  if (ipLimit.unavailable) return limitUncheckedResponse();
  if (!ipLimit.allowed) {
    return tooManyTriesResponse(ipLimit);
  }

  // Red team follow-up 2026-12-24: asked before the lookup, for every address.
  // Counted only for the ones with an account, another route's 429 would tell
  // which those are. The send below is not given the IP, or it counts twice.
  if (!(await accountEmailNetworkAllowed(ip))) {
    return NextResponse.json({ error: RESET_NETWORK_DAY_USED_MESSAGE }, { status: 429 });
  }

  try {
    // Lookup uses the same normalizeEmail() form stored at registration/login.
    const user = await prisma.user.findUnique({
      where: { email: normalizedEmail },
      select: { id: true, email: true },
    });

    if (user) {
      // A fresh single-use link; an older unused one is retired only once this
      // email is accepted, so a failed send leaves the earlier link working
      // (R56 new-customer L1). Best-effort: the boolean is intentionally not
      // branched on (no oracle).
      await issueAccountToken(prisma, user.id, "password_reset", (rawToken) =>
        deliverAccountEmail(
          user.email,
          buildPasswordResetEmail({ to: user.email, rawToken, baseUrl: process.env.NEXTAUTH_URL ?? "" }),
          "password-reset",
          // R85-A: past the address's daily resets one still goes when no
          // other link works (this one, just made, is left out).
          { hasLiveResetLink: () => hasLiveAccountToken(prisma, user.id, "password_reset", new Date(), hashAccountToken(rawToken)) },
        ),
      );
    }
  } catch (error) {
    // Never surface issuance/delivery failures to the caller — doing so would
    // turn a DB/transport error on the matched path into an existence oracle.
    // Log for ops visibility and fall through to the same uniform 200.
    logger.error("[POST /api/auth/forgot-password] issuance/delivery error", { error });
  }

  // Uniform success — identical for matched and unmatched addresses.
  return NextResponse.json({ ok: true }, { status: 200 });
}
