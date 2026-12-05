-- R96-L: the Website line, the text before the website in every post's footer.
-- Nullable with no default (null = "For more info visit"), so adding it is a
-- catalog-only change and the code still serving ignores it.
ALTER TABLE "Workspace" ADD COLUMN "websiteLine" TEXT;
