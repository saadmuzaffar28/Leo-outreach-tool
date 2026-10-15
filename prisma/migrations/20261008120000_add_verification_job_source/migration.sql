-- AlterTable
-- Captures the CSV row a batch job came from (name, practice, phone, custom
-- fields) so "add eligible results to a group" can create leads with the
-- original attributes instead of email-only rows. Nullable on purpose:
-- pasted lists and legacy jobs have no source row.
ALTER TABLE "VerificationJob" ADD COLUMN     "source" JSONB;