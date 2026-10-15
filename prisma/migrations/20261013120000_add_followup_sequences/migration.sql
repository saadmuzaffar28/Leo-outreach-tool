-- AlterTable
ALTER TABLE "BounceEvent" ADD COLUMN     "followUpStep" INTEGER;

-- AlterTable
ALTER TABLE "Campaign" ADD COLUMN     "followUpEnabled" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "followUpPaused" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "CampaignRecipient" ADD COLUMN     "googleThreadId" TEXT;

-- AlterTable
ALTER TABLE "EmailClickEvent" ADD COLUMN     "followUpStep" INTEGER;

-- AlterTable
ALTER TABLE "EmailOpenEvent" ADD COLUMN     "followUpStep" INTEGER;

-- AlterTable
ALTER TABLE "EmailReplyEvent" ADD COLUMN     "followUpStep" INTEGER;

-- CreateTable
CREATE TABLE "FollowUpStep" (
    "id" TEXT NOT NULL,
    "campaignId" TEXT NOT NULL,
    "stepNumber" INTEGER NOT NULL,
    "templateId" TEXT,
    "delayDays" INTEGER NOT NULL DEFAULT 14,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "FollowUpStep_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "FollowUpJob" (
    "id" TEXT NOT NULL,
    "campaignId" TEXT NOT NULL,
    "recipientId" TEXT NOT NULL,
    "stepNumber" INTEGER NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "scheduledFor" TIMESTAMP(3) NOT NULL,
    "sentAt" TIMESTAMP(3),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "leaseUntil" TIMESTAMP(3),
    "lastError" TEXT,
    "cancelledReason" TEXT,
    "subject" TEXT,
    "provider" TEXT,
    "mailboxId" TEXT,
    "messageId" TEXT,
    "providerMessageId" TEXT,
    "inReplyTo" TEXT,
    "templateSnapshot" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "followUpStepId" TEXT,

    CONSTRAINT "FollowUpJob_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "FollowUpStep_campaignId_idx" ON "FollowUpStep"("campaignId");

-- CreateIndex
CREATE INDEX "FollowUpStep_templateId_idx" ON "FollowUpStep"("templateId");

-- CreateIndex
CREATE UNIQUE INDEX "FollowUpStep_campaignId_stepNumber_key" ON "FollowUpStep"("campaignId", "stepNumber");

-- CreateIndex
CREATE INDEX "FollowUpJob_status_scheduledFor_idx" ON "FollowUpJob"("status", "scheduledFor");

-- CreateIndex
CREATE INDEX "FollowUpJob_campaignId_status_idx" ON "FollowUpJob"("campaignId", "status");

-- CreateIndex
CREATE INDEX "FollowUpJob_recipientId_idx" ON "FollowUpJob"("recipientId");

-- CreateIndex
CREATE INDEX "FollowUpJob_followUpStepId_idx" ON "FollowUpJob"("followUpStepId");

-- CreateIndex
CREATE UNIQUE INDEX "FollowUpJob_recipientId_stepNumber_key" ON "FollowUpJob"("recipientId", "stepNumber");

-- AddForeignKey
ALTER TABLE "FollowUpStep" ADD CONSTRAINT "FollowUpStep_campaignId_fkey" FOREIGN KEY ("campaignId") REFERENCES "Campaign"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FollowUpStep" ADD CONSTRAINT "FollowUpStep_templateId_fkey" FOREIGN KEY ("templateId") REFERENCES "EmailTemplate"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FollowUpJob" ADD CONSTRAINT "FollowUpJob_campaignId_fkey" FOREIGN KEY ("campaignId") REFERENCES "Campaign"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FollowUpJob" ADD CONSTRAINT "FollowUpJob_recipientId_fkey" FOREIGN KEY ("recipientId") REFERENCES "CampaignRecipient"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FollowUpJob" ADD CONSTRAINT "FollowUpJob_followUpStepId_fkey" FOREIGN KEY ("followUpStepId") REFERENCES "FollowUpStep"("id") ON DELETE SET NULL ON UPDATE CASCADE;
