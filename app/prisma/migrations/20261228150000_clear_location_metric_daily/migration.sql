-- Clears the copies of Google listing numbers stored from 2026-11-10 to
-- 2026-12-28. Google allows storing them for 30 days at most, and nothing has
-- read or written them since the app reads them from Google when it shows them.
-- The owner said yes to deleting them on 2026-12-28; it can't be undone.
-- The table stays for this release, because the code still serving while this
-- runs deletes from it on a disconnect. The next release drops it.
DELETE FROM "LocationMetricDaily";
