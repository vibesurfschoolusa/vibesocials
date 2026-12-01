-- YouTube visibility for new posts (2026-11-30). Nullable with no default, so
-- adding it is a catalog-only change and the code still serving ignores it.
ALTER TABLE "Workspace" ADD COLUMN "youtubePrivacyDefault" TEXT;
