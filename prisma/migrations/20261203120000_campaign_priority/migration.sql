-- Campaign send priority (higher sends first).
ALTER TABLE "Campaign" ADD COLUMN IF NOT EXISTS "priority" INTEGER NOT NULL DEFAULT 0;
