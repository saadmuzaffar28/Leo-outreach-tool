-- AlterTable
ALTER TABLE "CampaignRecipient" ADD COLUMN     "followUpStopReason" TEXT,
ADD COLUMN     "followUpStoppedAt" TIMESTAMP(3);
