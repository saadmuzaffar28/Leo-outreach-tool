import "dotenv/config";
import "./worker-alias";
import { runReplyWorker } from "../src/lib/analytics/reply-worker";

/**
 * Dedicated inbound-reply synchronisation worker.
 *
 * Deliberately a SEPARATE process from the campaign send-queue worker and the
 * warm-up worker. Reply sync talks to slow third-party APIs (Gmail, IMAP) and
 * must never be able to stall, starve, or delay real campaign sends. One
 * process per role, supervised by PM2, makes that guarantee structural rather
 * than a matter of careful code.
 *
 * Safe to run more than one instance: per-mailbox checkpoints are advanced only
 * after a successful page, and reply events are de-duplicated on ingestion.
 */
runReplyWorker()
  .then(() => process.exit(0))
  .catch((err) => {
    // Deliberately no credential-adjacent detail in this line: `err` could carry
    // an OAuth refresh failure or IMAP connection string.
    console.error("[reply-worker] fatal", err instanceof Error ? err.message : "unknown error");
    process.exit(1);
  });
