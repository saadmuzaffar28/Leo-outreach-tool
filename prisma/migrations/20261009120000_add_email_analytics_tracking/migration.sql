-- Campaign analytics: open tracking, reply tracking, bounce events,
-- mailbox sync checkpoints and per-campaign tracking opt-out.
--
-- All additions are additive. Nothing existing is altered or dropped, and
-- historical campaign/recipient/verification data is never touched.

-- Per-campaign opt-out. TRUE by default so pre-existing campaigns behave
-- exactly as before until re-started.
ALTER TABLE "Campaign" ADD COLUMN     "trackingEnabled" BOOLEAN NOT NULL DEFAULT true;

-- Unique unguessable tracking token + the outbound Message-ID used for reply
-- correlation, per recipient.
ALTER TABLE "CampaignRecipient" ADD COLUMN     "trackingId" TEXT;
ALTER TABLE "CampaignRecipient" ADD COLUMN     "trackingMessageId" TEXT;
CREATE UNIQUE INDEX "CampaignRecipient_trackingId_key" ON "CampaignRecipient"("trackingId");

-- ---------------------------------------------------------------------------
-- EmailOpenEvent — one recorded pixel request per recipient per dedupe window.
-- Append-only analytics; deliberately has no FK relations (see schema docs).
-- ---------------------------------------------------------------------------
CREATE TABLE "EmailOpenEvent" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "campaignId" TEXT NOT NULL,
    "recipientId" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "mailboxId" TEXT,
    "kind" TEXT NOT NULL DEFAULT 'unknown',
    "requesterHash" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "EmailOpenEvent_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "EmailOpenEvent_campaignId_createdAt_idx" ON "EmailOpenEvent"("campaignId", "createdAt");
CREATE INDEX "EmailOpenEvent_recipientId_createdAt_idx" ON "EmailOpenEvent"("recipientId", "createdAt");
CREATE INDEX "EmailOpenEvent_userId_createdAt_idx" ON "EmailOpenEvent"("userId", "createdAt");
CREATE INDEX "EmailOpenEvent_mailboxId_createdAt_idx" ON "EmailOpenEvent"("mailboxId", "createdAt");
CREATE INDEX "EmailOpenEvent_createdAt_idx" ON "EmailOpenEvent"("createdAt");

-- ---------------------------------------------------------------------------
-- EmailReplyEvent — attributed and unmatched inbound replies, idempotent.
-- ---------------------------------------------------------------------------
CREATE TABLE "EmailReplyEvent" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "campaignId" TEXT,
    "recipientId" TEXT,
    "provider" TEXT NOT NULL,
    "providerAccountId" TEXT NOT NULL,
    "externalId" TEXT NOT NULL,
    "messageHeaderId" TEXT,
    "inReplyTo" TEXT,
    "references" TEXT,
    "sender" TEXT NOT NULL,
    "subject" TEXT,
    "receivedAt" TIMESTAMP(3) NOT NULL,
    "matched" BOOLEAN NOT NULL DEFAULT false,
    "unmatchedReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "EmailReplyEvent_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "EmailReplyEvent_provider_providerAccountId_externalId_key"
    ON "EmailReplyEvent"("provider", "providerAccountId", "externalId");
CREATE INDEX "EmailReplyEvent_campaignId_receivedAt_idx" ON "EmailReplyEvent"("campaignId", "receivedAt");
CREATE INDEX "EmailReplyEvent_recipientId_idx" ON "EmailReplyEvent"("recipientId");
CREATE INDEX "EmailReplyEvent_userId_createdAt_idx" ON "EmailReplyEvent"("userId", "createdAt");
CREATE INDEX "EmailReplyEvent_providerAccountId_receivedAt_idx" ON "EmailReplyEvent"("providerAccountId", "receivedAt");
CREATE INDEX "EmailReplyEvent_createdAt_idx" ON "EmailReplyEvent"("createdAt");

-- ---------------------------------------------------------------------------
-- BounceEvent — evidence-backed delivery failures (SMTP envelope rejection).
-- ---------------------------------------------------------------------------
CREATE TABLE "BounceEvent" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "campaignId" TEXT,
    "recipientId" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "mailboxId" TEXT,
    "kind" TEXT NOT NULL,
    "code" TEXT,
    "source" TEXT NOT NULL,
    "dedupeKey" TEXT NOT NULL,
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BounceEvent_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "BounceEvent_recipientId_dedupeKey_key" ON "BounceEvent"("recipientId", "dedupeKey");
CREATE INDEX "BounceEvent_campaignId_at_idx" ON "BounceEvent"("campaignId", "at");
CREATE INDEX "BounceEvent_userId_at_idx" ON "BounceEvent"("userId", "at");
CREATE INDEX "BounceEvent_mailboxId_at_idx" ON "BounceEvent"("mailboxId", "at");
CREATE INDEX "BounceEvent_at_idx" ON "BounceEvent"("at");

-- ---------------------------------------------------------------------------
-- MailboxSyncCheckpoint — where the reply poller left off per mailbox.
-- ---------------------------------------------------------------------------
CREATE TABLE "MailboxSyncCheckpoint" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "providerAccountId" TEXT NOT NULL,
    "syncState" TEXT NOT NULL DEFAULT 'ok',
    "lastSyncedAt" TIMESTAMP(3),
    "lastError" TEXT,
    "lastErrorAt" TIMESTAMP(3),
    "lastCursor" TEXT,
    "lastUid" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MailboxSyncCheckpoint_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "MailboxSyncCheckpoint_provider_providerAccountId_key"
    ON "MailboxSyncCheckpoint"("provider", "providerAccountId");
CREATE INDEX "MailboxSyncCheckpoint_userId_idx" ON "MailboxSyncCheckpoint"("userId");