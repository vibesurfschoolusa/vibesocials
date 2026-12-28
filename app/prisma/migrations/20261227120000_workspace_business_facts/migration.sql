-- What the business offers, for the AI. One nullable column, so the previous code keeps working.
ALTER TABLE "Workspace" ADD COLUMN "businessFacts" TEXT;
