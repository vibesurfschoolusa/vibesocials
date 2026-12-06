import type { Platform } from "@prisma/client";

import { PLATFORM_ORDER } from "./platforms";

const KNOWN_PLATFORMS: ReadonlySet<string> = new Set(PLATFORM_ORDER);

/**
 * The platforms the post chose (its `publishMetadata.targetPlatforms`), in
 * display order, or null when it goes to whatever is connected then. One rule
 * for the client's review card (server/reviewLink.ts) and the footer change
 * that withdraws client approvals (lib/approval.ts), which is also loaded in
 * the browser, so this file imports nothing from the server.
 */
export function chosenPlatforms(publishMetadata: unknown): Platform[] | null {
  const targets = (publishMetadata as { targetPlatforms?: unknown } | null)?.targetPlatforms;
  if (!Array.isArray(targets)) return null;
  const known = targets.filter((p): p is Platform => typeof p === "string" && KNOWN_PLATFORMS.has(p));
  return known.length ? PLATFORM_ORDER.filter((p) => known.includes(p)) : null;
}
