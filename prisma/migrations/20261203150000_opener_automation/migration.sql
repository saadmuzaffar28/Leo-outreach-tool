-- Opener automation: add openers to a campaign N hours after their first open.
ALTER TABLE "Campaign" ADD COLUMN IF NOT EXISTS "autoAddOpenersAfterHours" INTEGER;
ALTER TABLE "Campaign" ADD COLUMN IF NOT EXISTS "isOpenerCampaign" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Campaign" ADD COLUMN IF NOT EXISTS "autoAddOpenersMinOpens" INTEGER NOT NULL DEFAULT 3;
