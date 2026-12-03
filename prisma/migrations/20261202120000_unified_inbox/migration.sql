-- Unified inbox: store reply bodies and read/archive state, plus replies sent from Leo.
-- Idempotent (IF NOT EXISTS) because the Vercel build applies migrations.
ALTER TABLE "EmailReplyEvent" ADD COLUMN IF NOT EXISTS "fromName" TEXT;
ALTER TABLE "EmailReplyEvent" ADD COLUMN IF NOT EXISTS "toEmail" TEXT;
ALTER TABLE "EmailReplyEvent" ADD COLUMN IF NOT EXISTS "snippet" TEXT;
ALTER TABLE "EmailReplyEvent" ADD COLUMN IF NOT EXISTS "bodyText" TEXT;
ALTER TABLE "EmailReplyEvent" ADD COLUMN IF NOT EXISTS "isRead" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "EmailReplyEvent" ADD COLUMN IF NOT EXISTS "archivedAt" TIMESTAMP(3);
CREATE INDEX IF NOT EXISTS "EmailReplyEvent_userId_archivedAt_receivedAt_idx" ON "EmailReplyEvent"("userId", "archivedAt", "receivedAt");

CREATE TABLE IF NOT EXISTS "InboxSentReply" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "replyEventId" TEXT NOT NULL,
    "smtpAccountId" TEXT,
    "fromEmail" TEXT NOT NULL,
    "toEmail" TEXT NOT NULL,
    "subject" TEXT NOT NULL,
    "bodyText" TEXT NOT NULL,
    "messageId" TEXT,
    "sentAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "InboxSentReply_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "InboxSentReply_userId_sentAt_idx" ON "InboxSentReply"("userId", "sentAt");
CREATE INDEX IF NOT EXISTS "InboxSentReply_replyEventId_idx" ON "InboxSentReply"("replyEventId");
DO $$ BEGIN
  ALTER TABLE "InboxSentReply" ADD CONSTRAINT "InboxSentReply_replyEventId_fkey" FOREIGN KEY ("replyEventId") REFERENCES "EmailReplyEvent"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
