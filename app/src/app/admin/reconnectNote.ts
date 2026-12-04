import type { Platform } from "@prisma/client";

import { platformLabel } from "@/lib/platforms";

/**
 * R85-S item 1: " (Instagram and X need reconnecting)" after the connected
 * list, naming the platforms so the operator can answer without asking; empty
 * when none does.
 */
export function reconnectNote(platforms: Platform[]): string {
  if (platforms.length === 0) return "";
  const names = platforms.map(platformLabel);
  const list = names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
  return ` (${list} ${names.length === 1 ? "needs" : "need"} reconnecting)`;
}
