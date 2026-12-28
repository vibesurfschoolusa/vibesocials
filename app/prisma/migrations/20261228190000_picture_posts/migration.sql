-- Picture posts (weekly auto-fill, "When photos run out"). Off for everyone
-- until an owner turns it on. Null brandColor: the logo's main color.
ALTER TABLE "Workspace" ADD COLUMN "autoFillPicturePosts" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Workspace" ADD COLUMN "brandColor" TEXT;

-- The words on a picture the app made; null for every uploaded file.
ALTER TABLE "MediaItem" ADD COLUMN "pictureWords" TEXT;

-- Empty since 20261228150000_clear_location_metric_daily, and named by no code
-- since that release.
DROP TABLE "LocationMetricDaily";
