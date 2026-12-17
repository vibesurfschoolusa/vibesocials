import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

/**
 * The weekly_auto_fill migration. It cannot run here (no database), so its
 * text is checked: additive only, because the release runs it while the
 * previous code is still serving.
 */
const SQL = readFileSync(
  fileURLToPath(new URL("../../prisma/migrations/20261216120000_weekly_auto_fill/migration.sql", import.meta.url)),
  "utf8",
);
const code = SQL.replace(/--.*$/gm, "");
const statements = code
  .split(";")
  .map((statement) => statement.replace(/\s+/g, " ").trim())
  .filter(Boolean);

describe("20261216120000_weekly_auto_fill", () => {
  it("only adds: no DROP, no ALTER COLUMN, no RENAME", () => {
    expect(code).not.toMatch(/\bDROP\b|\bALTER\s+COLUMN\b|\bRENAME\b/i);
  });

  it("adds every Workspace column nullable or with a constant default", () => {
    const adds = statements.filter((s) => s.startsWith('ALTER TABLE "Workspace" ADD COLUMN'));
    expect(adds).toHaveLength(5);
    const find = (name: string) => adds.find((s) => s.includes(`"${name}"`));
    expect(find("autoFillPlatforms")).toContain('NOT NULL DEFAULT ARRAY[]::"Platform"[]');
    expect(find("autoFillIncludeChildren")).toContain("NOT NULL DEFAULT false");
    for (const name of ["autoFillEnabledAt", "autoFillUserId", "autoFillTimeZone"]) {
      expect(find(name)).toBeDefined();
      expect(find(name)).not.toContain("NOT NULL");
    }
  });

  it("creates AutoFillRun with a unique (workspaceId, weekKey) and cascades from Workspace", () => {
    expect(statements.some((s) => s.startsWith('CREATE TABLE "AutoFillRun"'))).toBe(true);
    expect(statements).toContain(
      'CREATE UNIQUE INDEX "AutoFillRun_workspaceId_weekKey_key" ON "AutoFillRun"("workspaceId", "weekKey")',
    );
    expect(statements.join("\n")).toMatch(
      /ALTER TABLE "AutoFillRun" ADD CONSTRAINT "AutoFillRun_workspaceId_fkey" FOREIGN KEY \("workspaceId"\) REFERENCES "Workspace"\("id"\) ON DELETE CASCADE/,
    );
  });

  it("creates MediaVideoFrames cascading from MediaItem", () => {
    expect(statements.some((s) => s.startsWith('CREATE TABLE "MediaVideoFrames"'))).toBe(true);
    expect(statements.join("\n")).toMatch(
      /ALTER TABLE "MediaVideoFrames" ADD CONSTRAINT "MediaVideoFrames_mediaItemId_fkey" FOREIGN KEY \("mediaItemId"\) REFERENCES "MediaItem"\("id"\) ON DELETE CASCADE/,
    );
  });

  it("adds the nullable MediaItem and PostJob columns and indexes PostJob.autoFillRunId", () => {
    expect(statements).toContain('ALTER TABLE "MediaItem" ADD COLUMN "autoFillSkippedAt" TIMESTAMP(3)');
    expect(statements).toContain('ALTER TABLE "PostJob" ADD COLUMN "autoFillRunId" TEXT');
    expect(statements).toContain('CREATE INDEX "PostJob_autoFillRunId_idx" ON "PostJob"("autoFillRunId")');
  });

  it("ends in LF only", () => {
    expect(SQL).not.toContain("\r");
  });
});
