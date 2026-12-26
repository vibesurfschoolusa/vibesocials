import { NextResponse } from "next/server";

import { buildVerifyEmail, deliverAccountEmail, type AccountEmailSkipReason } from "@/lib/accountEmails";
import { issueAccountToken } from "@/lib/accountToken";
import { getCurrentUser } from "@/lib/auth";
import { prisma } from "@/lib/db";
import { logger } from "@/lib/logger";
import { checkRateLimit } from "@/lib/rateLimit";
import { tooManyTriesResponse } from "@/lib/tooManyTries";
import { signedOutResponse } from "@/lib/signedOutResponse";

/**
 * POST /api/auth/resend-verification — re-send the email-verification link for
 * the CURRENTLY SIGNED-IN user (scale-readiness spec §A). Unlike the anonymous
 * forgot-password request, this is an authenticated, self-service action, so it
 * can be explicit about its failure modes (already-verified, not configured)
 * without leaking any cross-account information — the caller only ever learns
 * facts about their own account.
 *
 * Order: authenticate → throttle (per user id) → reject if already verified →
 * require email to be configured → issue + deliver. Issuance lives INSIDE the
 * RESEND_API_KEY guard, so a deployment with email disabled never mints an
 * un-sendable token (keeps the AccountToken table clean; matches
 * deliverAccountEmail's own env gate).
 */

const RATE_LIMIT = { route: "auth/resend-verify", limit: 3, windowMs: 15 * 60 * 1000 } as const;
/** R85-A: one network making account after account can't resend without end. */
const IP_RATE_LIMIT = { route: "auth/resend-verify-ip", limit: 10, windowMs: 60 * 60 * 1000 } as const;

const SEND_FAILED = "We couldn't send the verification email just now. Please try again in a few minutes.";
/** R85-A fix round 3: the address's 3 a day are used; a retry fails until 00:00 UTC. */
const ADDRESS_DAY_USED =
  "We've sent the most confirmation emails we can to this address today. Use the newest one in your inbox, or try again after midnight UTC. If the address is wrong, change it in Settings.";
/** Red team follow-up 2026-12-24: the network's share (lib/accountEmails.ts) also lasts until 00:00 UTC. */
const NETWORK_DAY_USED =
  "People on this network have asked for the most account emails we send in a day. If you already have one, use the newest in your inbox. Otherwise try again from another network, or try again after midnight UTC.";
/** R85 lead: the service-wide daily cap also lasts until 00:00 UTC, so "a few minutes" would be untrue. */
const SERVICE_DAY_USED =
  "We can't send more confirmation emails today. Use the newest one in your inbox, or try again after midnight UTC.";

export async function POST(request: Request) {
  const user = await getCurrentUser();
  if (!user) {
    return signedOutResponse();
  }

  // Per-user throttle (this is an authenticated action, so the key is the user
  // id — not an ip). Bounds email-bombing of one's own inbox to 3/15min.
  const rateLimit = await checkRateLimit({ userId: user.id, ...RATE_LIMIT });
  if (!rateLimit.allowed) {
    return tooManyTriesResponse(rateLimit);
  }
  const ip = (request.headers.get("x-forwarded-for") ?? "unknown").split(",")[0].trim() || "unknown";
  const ipLimit = await checkRateLimit({ userId: `ip:${ip}`, ...IP_RATE_LIMIT });
  if (!ipLimit.allowed) {
    return tooManyTriesResponse(ipLimit);
  }

  // Nothing to do — and telling the user so is not an oracle (it's their own
  // account). Checked before the env gate so a verified user gets a clear 400
  // regardless of whether email happens to be configured.
  if (user.emailVerifiedAt) {
    return NextResponse.json({ error: "Your email is already verified." }, { status: 400 });
  }

  // No point issuing a token we can't email. Surface a distinct 503 so the UI
  // can explain the button is unavailable rather than silently succeeding.
  if (!process.env.RESEND_API_KEY) {
    return NextResponse.json({ error: "Email sending is not configured." }, { status: 503 });
  }

  try {
    // A fresh single-use link; the older unused one is retired only once this
    // email is accepted, so a failed resend leaves the link already in the
    // inbox working (R56 new-customer L1). deliverAccountEmail never throws;
    // false means the email service did not take the email (R5 new-customer
    // L2), so the person must not read "sent".
    // Set inside the callback; the cast keeps TypeScript from narrowing it to null.
    let skippedFor = null as AccountEmailSkipReason | null;
    const delivered = await issueAccountToken(prisma, user.id, "email_verify", (rawToken) =>
      deliverAccountEmail(
        user.email,
        buildVerifyEmail({ to: user.email, rawToken, baseUrl: process.env.NEXTAUTH_URL ?? "" }),
        "verify",
        { ip, onSkipped: (reason) => (skippedFor = reason) },
      ),
    );
    if (!delivered && skippedFor === "recipient-day") {
      return NextResponse.json({ error: ADDRESS_DAY_USED }, { status: 429 });
    }
    if (!delivered && skippedFor === "network-day") {
      return NextResponse.json({ error: NETWORK_DAY_USED }, { status: 429 });
    }
    if (!delivered && skippedFor === "service-day") {
      return NextResponse.json({ error: SERVICE_DAY_USED }, { status: 429 });
    }
    if (!delivered) {
      return NextResponse.json({ error: SEND_FAILED }, { status: 502 });
    }

    return NextResponse.json({ ok: true }, { status: 200 });
  } catch (error) {
    logger.error("[POST /api/auth/resend-verification] issuance/delivery error", { error });
    return NextResponse.json({ error: SEND_FAILED }, { status: 500 });
  }
}
