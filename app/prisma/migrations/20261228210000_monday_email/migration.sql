-- The Monday email's switch. A boolean with a default, so the previous code
-- keeps working with the new schema.
ALTER TABLE "User" ADD COLUMN "notifyMondayEmail" BOOLEAN NOT NULL DEFAULT true;
