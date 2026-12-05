-- R96 (2026-12-04): when a connection's refresh token ends, as LinkedIn or TikTok
-- said. Nullable with no default, so adding it is a catalog-only change and the
-- code still serving ignores it.
ALTER TABLE "SocialConnection" ADD COLUMN "refreshExpiresAt" TIMESTAMP(3);
