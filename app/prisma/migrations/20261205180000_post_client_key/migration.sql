-- R105-A (2026-12-05): the key a page sends with a post (Add many: each row's
-- own id), so a second request for the same post creates nothing. Additive: one
-- nullable column (a catalog-only change; the code still serving ignores it)
-- and a unique index on (workspaceId, clientKey). Every existing row has a
-- null key, and Postgres lets nulls repeat, so the index builds over today's
-- data. Building it briefly blocks writes to "PostJob", hence the bounded wait.
SET lock_timeout = '5s';

ALTER TABLE "PostJob" ADD COLUMN "clientKey" TEXT;

CREATE UNIQUE INDEX "PostJob_workspaceId_clientKey_key" ON "PostJob"("workspaceId", "clientKey");
