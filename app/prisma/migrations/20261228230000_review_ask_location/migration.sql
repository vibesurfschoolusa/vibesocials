-- "Ask for a review" at several locations (2026-12-28). Additive: one column that may be null.
-- The code still serving during the release never reads or writes it.

-- AlterTable
ALTER TABLE "ReviewAsk" ADD COLUMN     "locationName" TEXT;
