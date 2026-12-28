import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

/**
 * The picture_posts migration. It cannot run here (no database), so its text is
 * checked: the release runs it while the previous code is still serving. That
 * code (28 December's first release) no longer names the table this drops.
 */
const SQL = readFileSync(
  fileURLToPath(new URL("../../prisma/migrations/20261228190000_picture_posts/migration.sql", import.meta.url)),
  "utf8",
);
const statements = SQL.replace(/--.*$/gm, "")
  .split(";")
  .map((statement) => statement.replace(/\s+/g, " ").trim())
  .filter(Boolean);

describe("20261228190000_picture_posts", () => {
  it("adds columns the previous code can leave out, and drops the emptied Google numbers", () => {
    expect(statements).toEqual([
      'ALTER TABLE "Workspace" ADD COLUMN "autoFillPicturePosts" BOOLEAN NOT NULL DEFAULT false',
      'ALTER TABLE "Workspace" ADD COLUMN "brandColor" TEXT',
      'ALTER TABLE "MediaItem" ADD COLUMN "pictureWords" TEXT',
      'DROP TABLE "LocationMetricDaily"',
    ]);
  });
});
