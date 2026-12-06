import { NextResponse } from "next/server";

import { getCurrentUser } from "@/lib/auth";
import { prisma } from "@/lib/db";
import { invalidJsonBodyResponse, readJsonObject } from "@/lib/http";
import { limitUncheckedResponse } from "@/lib/limitUnchecked";
import { checkRateLimit } from "@/lib/rateLimit";
import { signedOutResponse } from "@/lib/signedOutResponse";
import { tooManyTriesResponse } from "@/lib/tooManyTries";

import { cleanPersonName, PERSON_NAME_MAX_LENGTH, PERSON_NAME_TOO_LONG } from "./personName";

/** Per person, per hour, like the other account changes; fails closed, as they do. */
const RATE_LIMIT = { route: "me/name", limit: 10, windowMs: 60 * 60 * 1000 } as const;

/**
 * GET /api/me/name: the signed-in person's own name, for Settings, Account
 * (R118-P item 1). Null when they gave none.
 */
export async function GET() {
  const user = await getCurrentUser();
  if (!user) {
    return signedOutResponse();
  }
  return NextResponse.json({ name: user.name ?? null });
}

/**
 * POST /api/me/name { name } (R118-P item 1): the name was written only at
 * sign-up, and others see it (Team, a post's "by" line, approval emails). The
 * person corrects it here, by sign-up's rule (./personName.ts); empty clears
 * it, as sign-up allows. The same name again writes nothing.
 */
export async function POST(request: Request) {
  const user = await getCurrentUser();
  if (!user) {
    return signedOutResponse();
  }

  const rateLimit = await checkRateLimit({ userId: user.id, ...RATE_LIMIT, failClosed: true });
  if (rateLimit.unavailable) return limitUncheckedResponse();
  if (!rateLimit.allowed) return tooManyTriesResponse(rateLimit);

  const body = await readJsonObject(request);
  if (!body) {
    return invalidJsonBodyResponse();
  }
  if (typeof body.name !== "string") {
    return NextResponse.json({ error: "Type your name, or leave the field empty." }, { status: 400 });
  }
  const name = cleanPersonName(body.name);
  if (name !== null && name.length > PERSON_NAME_MAX_LENGTH) {
    return NextResponse.json({ error: PERSON_NAME_TOO_LONG }, { status: 400 });
  }

  if ((user.name ?? null) !== name) {
    await prisma.user.updateMany({ where: { id: user.id }, data: { name } });
  }
  return NextResponse.json({ ok: true, name });
}
