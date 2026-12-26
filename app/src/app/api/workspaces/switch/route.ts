import { cookies } from "next/headers";
import { NextResponse } from "next/server";

import { prisma } from "@/lib/db";
import { invalidJsonBodyResponse, readJsonObject } from "@/lib/http";
import { checkRateLimit } from "@/lib/rateLimit";
import { tooManyTriesResponse } from "@/lib/tooManyTries";
import { ACTIVE_WORKSPACE_COOKIE, getWorkspaceContext } from "@/lib/workspace";
import { signedOutResponse } from "@/lib/signedOutResponse";

/**
 * POST /api/workspaces/switch { workspaceId }
 *
 * Sets the active-workspace cookie (design doc §1) after re-validating that
 * the caller is actually a member of `workspaceId` — the cookie is a hint,
 * never an authority, so every switch is membership-checked fresh here
 * rather than trusting the client's request.
 */
export async function POST(request: Request) {
  // Before the caller is checked: a request held open must not act on an old answer (lib/bodyBeforeCaller.guard.test.ts).
  const body = await readJsonObject(request);
  const context = await getWorkspaceContext();

  if (!context) {
    return signedOutResponse();
  }

  // Post-release review (Task D): this mutation was unguarded — per-user
  // throttle, same shared 429 envelope as posts/[postJobId]'s
  // enforceMutateRateLimit (body + Retry-After header).
  const rateLimit = await checkRateLimit({
    userId: context.user.id,
    route: "workspaces/switch",
    limit: 60,
    windowMs: 5 * 60 * 1000,
  });
  if (!rateLimit.allowed) {
    return tooManyTriesResponse(rateLimit);
  }
  if (!body) {
    return invalidJsonBodyResponse();
  }

  if (typeof body.workspaceId !== "string" || !body.workspaceId.trim()) {
    return NextResponse.json({ error: "workspaceId is required." }, { status: 400 });
  }

  const membership = await prisma.workspaceMember.findFirst({
    where: { workspaceId: body.workspaceId, userId: context.user.id },
  });

  if (!membership) {
    // R49 pages-a L4: the account menu and /workspaces show this as sent, and
    // a list drawn before a removal can still offer the workspace; reloading
    // either page reads the list again.
    return NextResponse.json(
      { error: "You're no longer a member of that workspace. Reload the page to see your workspaces." },
      { status: 403 },
    );
  }

  const cookieStore = await cookies();
  cookieStore.set(ACTIVE_WORKSPACE_COOKIE, membership.workspaceId, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: 60 * 60 * 24 * 365,
  });

  return NextResponse.json({ ok: true, workspaceId: membership.workspaceId }, { status: 200 });
}
