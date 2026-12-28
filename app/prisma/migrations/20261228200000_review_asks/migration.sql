-- "Ask for a review" (2026-12-28). Additive: one new table with its indexes.
-- The code still serving during the release never reads or writes it.

-- CreateTable
CREATE TABLE "ReviewAsk" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "firstName" TEXT NOT NULL,
    "askedById" TEXT NOT NULL,
    "askedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "remindedAt" TIMESTAMP(3),
    "closedAt" TIMESTAMP(3),

    CONSTRAINT "ReviewAsk_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ReviewAsk_workspaceId_askedAt_idx" ON "ReviewAsk"("workspaceId", "askedAt");

-- CreateIndex
CREATE INDEX "ReviewAsk_askedAt_idx" ON "ReviewAsk"("askedAt");

-- AddForeignKey
ALTER TABLE "ReviewAsk" ADD CONSTRAINT "ReviewAsk_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;
