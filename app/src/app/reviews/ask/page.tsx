import type { Metadata } from "next";
import { redirect } from "next/navigation";

import { businessNameOf } from "@/lib/businessFacts";
import { prisma } from "@/lib/db";
import { getWorkspaceContext } from "@/lib/workspace";
import { savedLocationName } from "@/server/googleReviews";
import { loadReviewAsks } from "@/server/reviewAsks";

import type { SavedLocation } from "./ask-location";
import { AskView } from "./ask-view";

export const metadata: Metadata = { title: "Ask for a review | Vibe Socials" };

async function readSavedLocation(workspaceId: string): Promise<SavedLocation | null> {
  const connection = await prisma.socialConnection.findFirst({
    where: { workspaceId, platform: "google_business_profile" },
    select: { metadata: true },
  });
  const id = savedLocationName(connection?.metadata);
  if (!id) return null;
  const { locationTitle } = connection?.metadata as { locationTitle?: unknown };
  return { id, title: (typeof locationTitle === "string" && locationTitle.trim()) || null };
}

/** "Ask for a review" (2026-12-28), made for a phone held next to a customer. */
export default async function AskPage() {
  const context = await getWorkspaceContext();
  if (!context) {
    redirect(`/login?callbackUrl=${encodeURIComponent("/reviews/ask")}`);
  }
  const loadedAt = new Date();
  const { id, name } = context.workspace;
  const [{ asks, askedLast30Days }, savedLocation] = await Promise.all([
    loadReviewAsks(id, loadedAt),
    readSavedLocation(id),
  ]);
  // key: remount on a workspace switch, as the Reviews page does.
  return (
    <AskView
      key={id}
      workspaceId={id}
      isMember={context.role === "member"}
      businessName={businessNameOf(name)}
      savedLocation={savedLocation}
      asks={asks}
      askedLast30Days={askedLast30Days}
      loadedAt={loadedAt.toISOString()}
    />
  );
}
