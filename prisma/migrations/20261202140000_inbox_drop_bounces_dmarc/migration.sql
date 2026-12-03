-- Unified inbox no longer keeps bounce notices or DMARC reports: remove the
-- ones already stored. Only inbox-era rows (never matched campaign replies).
DELETE FROM "EmailReplyEvent"
WHERE "matched" = false
  AND (
    "kind" = 'bounce'
    OR "sender" ILIKE '%dmarc%'
    OR "subject" ~* '^(\[preview\]\s*)?report\s+domain:'
  );
