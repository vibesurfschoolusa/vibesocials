/**
 * Test helper (R100-V): evaluates the subset of a Prisma SocialConnection
 * where clause that revokeAtPlatform.ts builds (AND, OR, equals, in, notIn, not,
 * and a metadata path with equals or string_starts_with) over plain rows, so
 * a fake client can answer findFirst and findMany the way Postgres would.
 */
export type ConnectionRow = {
  id: string;
  platform: string;
  userId: string;
  workspaceId: string;
  accountIdentifier: string;
  metadata: Record<string, unknown> | null;
};

export function matchesConnectionWhere(row: ConnectionRow, where: Record<string, unknown>): boolean {
  return Object.entries(where).every(([key, value]) => {
    if (key === "AND") return (value as Record<string, unknown>[]).every((w) => matchesConnectionWhere(row, w));
    if (key === "OR") return (value as Record<string, unknown>[]).some((w) => matchesConnectionWhere(row, w));
    if (key === "metadata") {
      const filter = value as { path: string[]; equals?: string; string_starts_with?: string };
      const found = row.metadata?.[filter.path[0]];
      if (typeof found !== "string") return false;
      if (filter.equals !== undefined) return found === filter.equals;
      if (filter.string_starts_with !== undefined) return found.startsWith(filter.string_starts_with);
      return false;
    }
    const actual = (row as Record<string, unknown>)[key];
    if (value && typeof value === "object") {
      if ("in" in (value as object)) return (value as { in: unknown[] }).in.includes(actual);
      if ("notIn" in (value as object)) return !(value as { notIn: unknown[] }).notIn.includes(actual);
      if ("not" in (value as object)) return actual !== (value as { not: unknown }).not;
    }
    return actual === value;
  });
}
