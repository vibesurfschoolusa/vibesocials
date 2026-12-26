import { NextResponse } from "next/server";
import { Platform, Prisma } from "@prisma/client";

import { requireOwnerContext } from "@/lib/workspace";
import { prisma } from "@/lib/db";
import { invalidJsonBodyResponse, readJsonObject } from "@/lib/http";
import { renderedWorkspaceRefusal, sentWorkspaceId } from "@/lib/workspaceChanged";
import { watchedLocationsSetting } from "@/server/googleReviews";

import { GBP_DISCONNECTED_MESSAGE, GOOGLE_NO_ANSWER_MESSAGE, googleRouteRateLimit, listGbpLocations } from "../gbpLocations";

export const runtime = "nodejs";

export const WATCH_NONE_MESSAGE =
  "Tick at least one location to watch for reviews. To stop counting a location's reviews, untick it and keep another ticked.";
const WATCH_INVALID_MESSAGE = "The locations to watch weren't sent as a list. Reload this page, then try again.";
const WATCH_NOT_LISTED_MESSAGE =
  "One of those locations isn't one this Google account manages. Press Fetch locations from Google and tick them again.";

/** R78-E: the choice changed after the page read it. */
export const WATCH_CHANGED_MESSAGE =
  "The locations to watch were changed somewhere else. Press Fetch locations from Google to see them, then make your change again.";

/** The same choice: both all (null), or the same names in any order. */
function sameChoice(a: string[] | null, b: string[] | null): boolean {
  if (a === null || b === null) return a === b;
  return JSON.stringify([...new Set(a)].sort()) === JSON.stringify([...new Set(b)].sort());
}

/** More than any login lists in practice; bounds what is read from the body. */
const MAX_WATCHED = 500;

/**
 * GET /api/connections/google_business_profile/watched-locations - the
 * owner's "Watch reviews at" choice (WA, 30 Nov): a list of resource names,
 * or null for every location the Google login lists. Owner-only, as every
 * setting of the Google connection is; read from the database only.
 */
export async function GET(request: Request) {
  const contextOrError = await requireOwnerContext();
  if (contextOrError instanceof NextResponse) return contextOrError;
  const refusal = renderedWorkspaceRefusal(sentWorkspaceId(request), contextOrError);
  if (refusal) return refusal;

  const connection = await prisma.socialConnection.findFirst({
    where: { workspaceId: contextOrError.workspace.id, platform: Platform.google_business_profile },
    select: { metadata: true },
  });
  return NextResponse.json({ watchedLocations: watchedLocationsSetting(connection?.metadata) });
}

/**
 * POST - saves the choice, in the order the location route checks a save:
 * owner, rate limit, the page's workspace, the body, the connection, then
 * every name against the login's listing. Every location ticked in a complete
 * listing is stored as null, so locations added on Google later are watched too. The
 * write merges onto the metadata as it is now (re-read), so the location and
 * the review-alert markers written meanwhile are kept.
 */
export async function POST(request: Request) {
  // Before the caller is checked: a request held open must not act on an old answer (lib/bodyBeforeCaller.guard.test.ts).
  const body = await readJsonObject(request);
  const contextOrError = await requireOwnerContext();
  if (contextOrError instanceof NextResponse) return contextOrError;
  const { user, workspace } = contextOrError;

  const limited = await googleRouteRateLimit(user.id, "google_business_profile/watched-locations");
  if (limited) return limited;
  if (!body) return invalidJsonBodyResponse();
  const refusal = renderedWorkspaceRefusal(body.workspaceId, contextOrError);
  if (refusal) return refusal;

  const sent = body.watchedLocations;
  if (!Array.isArray(sent) || sent.length > MAX_WATCHED || !sent.every((name) => typeof name === "string")) {
    return NextResponse.json({ error: WATCH_INVALID_MESSAGE }, { status: 400 });
  }
  const wanted = new Set((sent as string[]).map((name) => name.trim()).filter(Boolean));
  if (wanted.size === 0) return NextResponse.json({ error: WATCH_NONE_MESSAGE }, { status: 400 });

  // R78-E: the choice the form last read (null is all). The save lands only
  // over that same choice, so a page left open never undoes another owner's.
  // Read as the stored value is (watchedLocationsSetting): an empty list is all.
  // Left out (an older open page): saved as before.
  const base = body.baseWatchedLocations;
  if (base !== undefined && base !== null && (!Array.isArray(base) || base.length > MAX_WATCHED || !base.every((name) => typeof name === "string"))) {
    return NextResponse.json({ error: WATCH_INVALID_MESSAGE }, { status: 400 });
  }
  const baseChoice = base === undefined ? undefined : watchedLocationsSetting({ watchedLocations: base });

  const connection = await prisma.socialConnection.findFirst({
    where: { workspaceId: workspace.id, platform: Platform.google_business_profile },
  });
  if (!connection) return NextResponse.json({ error: GBP_DISCONNECTED_MESSAGE }, { status: 400 });

  const listed = await listGbpLocations(connection);
  if (!listed.ok) return listed.response;
  const names = listed.locations.map((location) => location.resourceName);
  const known = new Set(names);
  if ([...wanted].some((name) => !known.has(name))) {
    // As the location route: missing from a list Google sent only in part is
    // Google's failure, not a refusal.
    return listed.complete || listed.refusedOnly
      ? NextResponse.json({ error: WATCH_NOT_LISTED_MESSAGE }, { status: 400 })
      : NextResponse.json({ error: GOOGLE_NO_ANSWER_MESSAGE }, { status: 503 });
  }
  // null (all, new ones included) only when the listing is whole: from a list
  // Google sent in part, "every listed one ticked" says nothing about the rest.
  const watchedLocations =
    listed.complete && names.every((name) => wanted.has(name)) ? null : names.filter((name) => wanted.has(name));

  const fresh = await prisma.socialConnection.findUnique({ where: { id: connection.id }, select: { metadata: true } });
  if (!fresh) return NextResponse.json({ error: GBP_DISCONNECTED_MESSAGE }, { status: 400 });
  const metadata =
    fresh.metadata && typeof fresh.metadata === "object" && !Array.isArray(fresh.metadata)
      ? (fresh.metadata as Record<string, unknown>)
      : {};
  if (baseChoice !== undefined && !sameChoice(watchedLocationsSetting(metadata), baseChoice)) {
    return NextResponse.json({ error: WATCH_CHANGED_MESSAGE }, { status: 409 });
  }

  await prisma.socialConnection.update({
    where: { id: connection.id },
    data: { metadata: { ...metadata, watchedLocations } as Prisma.InputJsonObject },
  });

  return NextResponse.json({ ok: true, watchedLocations });
}
