import { businessNameOf } from "@/lib/businessFacts";
import { prisma } from "@/lib/db";

/**
 * What customers know the business as, for the pictures and messages the app
 * makes: the workspace's name, or the chosen Google listing's while the
 * workspace still has the name sign-up gave it. Null when neither is known.
 */
export async function readBusinessName(workspace: { id: string; name: string | null }): Promise<string | null> {
  const own = businessNameOf(workspace.name);
  if (own) return own;
  const google = await prisma.socialConnection.findUnique({
    where: { workspaceId_platform: { workspaceId: workspace.id, platform: "google_business_profile" } },
    select: { metadata: true },
  });
  const title = (google?.metadata as { locationTitle?: unknown } | null | undefined)?.locationTitle;
  return typeof title === "string" ? businessNameOf(title) : null;
}
