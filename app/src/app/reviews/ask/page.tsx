import type { Metadata } from "next";
import { redirect } from "next/navigation";

import { getWorkspaceContext } from "@/lib/workspace";
import { readBusinessName } from "@/server/businessName";
import { loadReviewAsks } from "@/server/reviewAsks";

import { AskView } from "./ask-view";

export const metadata: Metadata = { title: "Ask for a review | Vibe Socials" };

/** "Ask for a review" (2026-12-28), made for a phone held next to a customer. */
export default async function AskPage() {
  const context = await getWorkspaceContext();
  if (!context) {
    redirect(`/login?callbackUrl=${encodeURIComponent("/reviews/ask")}`);
  }
  const loadedAt = new Date();
  const { id, name } = context.workspace;
  const [{ asks, askedLast30Days }, businessName] = await Promise.all([
    loadReviewAsks(id, loadedAt),
    readBusinessName({ id, name }),
  ]);
  // key: remount on a workspace switch, as the Reviews page does.
  return (
    <AskView
      key={id}
      workspaceId={id}
      isMember={context.role === "member"}
      businessName={businessName}
      asks={asks}
      askedLast30Days={askedLast30Days}
      loadedAt={loadedAt.toISOString()}
    />
  );
}
