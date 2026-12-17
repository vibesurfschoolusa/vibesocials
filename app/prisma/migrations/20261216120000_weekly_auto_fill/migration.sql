-- Weekly auto-fill (2026-12-16). Additive only: nullable columns or columns
-- with a constant default, two new tables, new indexes. The code still serving
-- during the release never reads or writes any of it, so it keeps working.

-- AlterTable
ALTER TABLE "Workspace" ADD COLUMN "autoFillEnabledAt" TIMESTAMP(3);
ALTER TABLE "Workspace" ADD COLUMN "autoFillUserId" TEXT;
ALTER TABLE "Workspace" ADD COLUMN "autoFillTimeZone" TEXT;
ALTER TABLE "Workspace" ADD COLUMN "autoFillPlatforms" "Platform"[] NOT NULL DEFAULT ARRAY[]::"Platform"[];
ALTER TABLE "Workspace" ADD COLUMN "autoFillIncludeChildren" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "MediaItem" ADD COLUMN "autoFillSkippedAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "PostJob" ADD COLUMN "autoFillRunId" TEXT;

-- CreateTable
CREATE TABLE "AutoFillRun" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "weekKey" TEXT,
    "periodStart" TIMESTAMP(3) NOT NULL,
    "periodEnd" TIMESTAMP(3) NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'started',
    "attempts" INTEGER NOT NULL DEFAULT 1,
    "filesConsidered" INTEGER NOT NULL DEFAULT 0,
    "postsBooked" INTEGER NOT NULL DEFAULT 0,
    "emptyTimes" INTEGER NOT NULL DEFAULT 0,
    "leftOutForChildren" INTEGER NOT NULL DEFAULT 0,
    "emailedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AutoFillRun_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MediaVideoFrames" (
    "mediaItemId" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "frames" JSONB,
    "durationSec" DOUBLE PRECISION,
    "captureFailedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MediaVideoFrames_pkey" PRIMARY KEY ("mediaItemId")
);

-- CreateIndex
CREATE UNIQUE INDEX "AutoFillRun_workspaceId_weekKey_key" ON "AutoFillRun"("workspaceId", "weekKey");

-- CreateIndex
CREATE INDEX "AutoFillRun_workspaceId_createdAt_idx" ON "AutoFillRun"("workspaceId", "createdAt");

-- CreateIndex
CREATE INDEX "MediaVideoFrames_workspaceId_idx" ON "MediaVideoFrames"("workspaceId");

-- CreateIndex
CREATE INDEX "PostJob_autoFillRunId_idx" ON "PostJob"("autoFillRunId");

-- AddForeignKey
ALTER TABLE "AutoFillRun" ADD CONSTRAINT "AutoFillRun_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MediaVideoFrames" ADD CONSTRAINT "MediaVideoFrames_mediaItemId_fkey" FOREIGN KEY ("mediaItemId") REFERENCES "MediaItem"("id") ON DELETE CASCADE ON UPDATE CASCADE;
