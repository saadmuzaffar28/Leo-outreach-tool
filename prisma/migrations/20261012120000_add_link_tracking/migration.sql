-- Campaign analytics: LINK/click tracking (additive).
--
-- Nothing existing is altered or dropped; historical campaign/recipient data
-- is untouched. Link tracking is opt-in (default false) so pre-existing sends
-- are byte-identical until a campaign explicitly enables it.

-- Per-campaign opt-in for link/click tracking. FALSE by default so the send
-- path keeps building messages exactly as before.
ALTER TABLE "Campaign" ADD COLUMN     "linkTrackingEnabled" BOOLEAN NOT NULL DEFAULT false;

-- ---------------------------------------------------------------------------
-- EmailClickEvent — one recorded click per recipient per dedupe window.
-- Append-only analytics; deliberately has no FK relations (see schema docs).
-- ---------------------------------------------------------------------------
CREATE TABLE "EmailClickEvent" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "campaignId" TEXT NOT NULL,
    "recipientId" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "mailboxId" TEXT,
    "destination" TEXT NOT NULL,
    "kind" TEXT NOT NULL DEFAULT 'unknown',
    "requesterHash" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "EmailClickEvent_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "EmailClickEvent_campaignId_createdAt_idx" ON "EmailClickEvent"("campaignId", "createdAt");
CREATE INDEX "EmailClickEvent_recipientId_createdAt_idx" ON "EmailClickEvent"("recipientId", "createdAt");
CREATE INDEX "EmailClickEvent_userId_createdAt_idx" ON "EmailClickEvent"("userId", "createdAt");
CREATE INDEX "EmailClickEvent_mailboxId_createdAt_idx" ON "EmailClickEvent"("mailboxId", "createdAt");
CREATE INDEX "EmailClickEvent_campaignId_destination_idx" ON "EmailClickEvent"("campaignId", "destination");
CREATE INDEX "EmailClickEvent_createdAt_idx" ON "EmailClickEvent"("createdAt");
