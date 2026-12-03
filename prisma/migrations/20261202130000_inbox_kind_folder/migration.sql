-- Unified inbox: message kind (reply/auto_reply/bounce/other) and folder (inbox/spam).
ALTER TABLE "EmailReplyEvent" ADD COLUMN IF NOT EXISTS "kind" TEXT NOT NULL DEFAULT 'reply';
ALTER TABLE "EmailReplyEvent" ADD COLUMN IF NOT EXISTS "folder" TEXT NOT NULL DEFAULT 'inbox';
