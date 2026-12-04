/**
 * Follow-up send worker.
 *
 * Runs INSIDE the existing campaign worker loop (see `runWorker`) — there is no
 * second queue daemon. It claims one due job at a time with the same atomic
 * lease pattern the initial-send path uses, re-checks every stop condition
 * immediately before sending, and only after a successful send does it schedule
 * the next step. It shares the process-wide rate limiter and the persistent
 * daily counter, so it can never bypass the campaign's limits.
 *
 * NOT duplicated from the initial path: mailbox selection, personalization,
 * signature resolution, quota accounting and error classification all call the
 * SAME helpers the initial send uses.
 */

import { prisma } from "@/lib/prisma";
import { env } from "@/lib/env";
import {
  decryptAccount,
  getAuthorizedOAuthClient,
  mergeStoredTokens,
  sendMessage,
  type GmailOAuthClient,
} from "@/lib/google";
import {
  decryptMicrosoftAccount,
  encryptMicrosoftTokens,
  getAuthorizedMicrosoft,
  sendMicrosoftMail,
  GRAPH_SENT_MARKER,
} from "@/lib/microsoft";
import { buildRawMessage, htmlBody, plainBody, type MailMessage } from "@/lib/message";
import {
  decryptSmtpCredentials,
  sendSmtpMail,
  smtpSenderName,
  summarizeSmtpSend,
  SmtpError,
  type SmtpSecurity,
} from "@/lib/smtp";
import { buildUnsubscribeUrl, isSuppressed } from "@/lib/suppression";
import { personalize } from "@/lib/personalization";
import { resolveSignatureForSend } from "@/lib/signature";
import { fillSubject, pickRecipientSender } from "@/lib/campaigns";
import { decideSendError } from "@/lib/send-queue";
import { followUpMessageId, trackingMessageId } from "@/lib/analytics/tracking";
import { buildClickUrl } from "@/lib/analytics/clicks";
import { recordSmtpRejection } from "@/lib/analytics/bounces";
import {
  clearRateLimitState,
  getDailyCounter,
  incrementDailyCounter,
  isQuotaPaused,
  type SendProvider,
} from "@/lib/quota";
import { getSendSettings, type SendSettingsData } from "@/lib/settings";
import { sendRateLimiter } from "@/lib/rate-limiter";
import { snapshotFromTemplate, type TemplateSnapshot } from "@/lib/templates";
import { decideFollowUp } from "@/lib/followups/eligibility";
import { replySubject } from "@/lib/followups/plan";
import { cancelRemainingFollowUps, scheduleFollowUpStep } from "@/lib/followups/service";

/** Lease for an atomic follow-up claim — covers a crashed worker. */
const CLAIM_LEASE_MS = 10 * 60 * 1000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface FollowUpSettings {
  settings: SendSettingsData;
}

/**
 * Process every follow-up job that is due. Returns the number of jobs for which
 * an attempt (send or terminal decision) was made.
 */
export async function processDueFollowUps(): Promise<number> {
  const now = new Date();
  const due = await prisma.followUpJob.findMany({
    where: {
      OR: [
        { status: "pending", scheduledFor: { lte: now } },
        { status: "sending", leaseUntil: { lte: now } },
      ],
      campaign: { followUpEnabled: true, followUpPaused: false, status: "active" },
    },
    include: {
      campaign: {
        include: { googleAccount: true, microsoftAccount: true, smtpAccount: true },
      },
      recipient: { include: { smtpAccount: true, lead: true } },
      step: { include: { template: true } },
    },
    orderBy: [{ scheduledFor: "asc" }, { id: "asc" }],
    take: 10,
  });
  if (due.length === 0) return 0;

  const settingsCache = new Map<string, FollowUpSettings["settings"]>();
  const suppressionCache = new Map<string, ReadonlySet<string>>();

  async function settingsFor(userId: string): Promise<FollowUpSettings["settings"]> {
    let s = settingsCache.get(userId);
    if (!s) {
      s = await getSendSettings(userId);
      settingsCache.set(userId, s);
    }
    return s;
  }
  async function suppressedFor(userId: string): Promise<ReadonlySet<string>> {
    let set = suppressionCache.get(userId);
    if (set === undefined) {
      const rows = await prisma.suppression.findMany({ where: { userId }, select: { email: true } });
      set = new Set(rows.map((r) => r.email.toLowerCase()));
      suppressionCache.set(userId, set);
    }
    return set;
  }

  let processed = 0;

  for (const job of due) {
    const rec = job.recipient;
    const campaign = job.campaign;
    const userId = campaign.userId;

    // --- Stop-condition re-check (immediately before claim) ---------------
    const [suppressed, genuineReply, hardBounce] = await Promise.all([
      suppressedFor(userId).then((set) => isSuppressed(rec.recipient, set)),
      prisma.emailReplyEvent.count({
        where: { recipientId: rec.id, matched: true },
      }).then((n) => n > 0),
      prisma.bounceEvent
        .count({ where: { recipientId: rec.id, kind: "hard" } })
        .then((n) => n > 0),
    ]);

    const decision = decideFollowUp({
      campaignStatus: campaign.status,
      sequencePaused: campaign.followUpPaused,
      recipientStatus: rec.status,
      hasGenuineReply: genuineReply,
      hasHardBounce: hardBounce,
      suppressed,
      manuallyStopped: rec.followUpStoppedAt !== null,
    });

    if (decision.action === "cancel") {
      await prisma.followUpJob.updateMany({
        where: { id: job.id, status: { in: ["pending", "sending"] } },
        data: { status: "cancelled", cancelledReason: decision.reason },
      });
      await cancelRemainingFollowUps({ campaignId: campaign.id, recipientId: rec.id, reason: decision.reason! });
      processed++;
      continue;
    }
    if (decision.action === "defer") {
      continue; // stays pending; retried on a later tick
    }

    // --- Provider + mailbox (frozen assignment; never re-distributed) -----
    const decided = pickRecipientSender({
      recipientSmtp: rec.smtpAccount,
      campaignSmtp: campaign.smtpAccount,
      campaignMicrosoft: campaign.microsoftAccount,
      campaignGoogle: campaign.googleAccount,
    });
    if (!decided) {
      await prisma.followUpJob.updateMany({
        where: { id: job.id, status: { in: ["pending", "sending"] } },
        data: { status: "failed", lastError: "No sending account connected to this campaign" },
      });
      processed++;
      continue;
    }
    const provider: SendProvider = decided.kind;
    const smtpAccount = provider === "smtp" ? (rec.smtpAccount ?? campaign.smtpAccount) : null;
    const googleAccount = provider === "google" ? campaign.googleAccount : null;
    const microsoftAccount = provider === "microsoft" ? campaign.microsoftAccount : null;
    const rawAccount = smtpAccount ?? microsoftAccount ?? googleAccount;
    if (!rawAccount) {
      await prisma.followUpJob.updateMany({
        where: { id: job.id, status: { in: ["pending", "sending"] } },
        data: { status: "failed", lastError: "No sending account connected to this campaign" },
      });
      processed++;
      continue;
    }

    const settings = await settingsFor(userId);
    const quotaPausedUntil =
      provider === "smtp"
        ? null
        : (rawAccount as { quotaPausedUntil: Date | null }).quotaPausedUntil;
    if (isQuotaPaused(quotaPausedUntil)) continue;

    const policy = {
      messagesPerMinute: settings.messagesPerMinute,
      minDelaySeconds: settings.minDelaySeconds,
    };
    if (!sendRateLimiter.canSend(rawAccount.id, policy)) continue;

    const counter = await getDailyCounter(provider, rawAccount.id, userId);
    if (counter.messagesSent >= settings.dailySendLimit) {
      // Daily budget spent — defer; the counter resets with the date.
      continue;
    }

    const tpl = job.step?.template;
    if (!tpl) {
      await prisma.followUpJob.updateMany({
        where: { id: job.id, status: { in: ["pending", "sending"] } },
        data: { status: "failed", lastError: "Follow-up template missing" },
      });
      processed++;
      continue;
    }

    // --- Atomic claim -----------------------------------------------------
    const claimed = await prisma.followUpJob.updateMany({
      where: {
        id: job.id,
        OR: [{ status: "pending" }, { status: "sending", leaseUntil: { lte: now } }],
      },
      data: {
        status: "sending",
        attempts: { increment: 1 },
        leaseUntil: new Date(now.getTime() + CLAIM_LEASE_MS),
      },
    });
    if (claimed.count !== 1) continue; // another worker won the race
    const attemptsUsed = job.attempts + 1;

    const stepNumber = job.stepNumber;

    // --- Build the message ------------------------------------------------
    const googleAccountData = provider === "google" ? decryptAccount(googleAccount!) : null;
    const microsoftAccountData =
      provider === "microsoft" ? decryptMicrosoftAccount(microsoftAccount!) : null;
    const fromEmail =
      provider === "smtp"
        ? smtpAccount!.email
        : provider === "microsoft"
          ? microsoftAccountData!.microsoftEmail
          : googleAccountData!.googleEmail;

    const values = {
      first_name: rec.lead?.firstName ?? "",
      last_name: rec.lead?.lastName ?? "",
      email: rec.recipient,
      practice_name: rec.lead?.practiceName ?? "",
      icebreaker: rec.lead?.customField1 ?? "",
      pain_point: rec.lead?.customField2 ?? "",
    };
    const subject = replySubject(fillSubject(tpl.subject, values));
    const body = personalize(tpl.body, values);

    const signatureHtml = resolveSignatureForSend({
      templateUseSignature: tpl.useSignature,
      templateOverride: tpl.signatureOverride || null,
      accountSignatureEnabled: provider === "smtp" ? Boolean(smtpAccount?.signatureEnabled) : false,
      accountSignatureHtml: provider === "smtp" ? (smtpAccount?.signatureHtml ?? null) : null,
      accountOverride:
        provider === "smtp"
          ? null
          : ((rawAccount as { signatureOverride: string | null }).signatureOverride ?? null),
      gmailSignature: provider === "google" ? (googleAccountData?.signature ?? null) : null,
    });

    const fromName =
      provider === "smtp"
        ? smtpSenderName(smtpAccount!)
        : campaign.senderName?.trim() || env.SENDER_NAME;

    const trackingBase = (
      env.TRACKING_DOMAIN.trim() ? `https://${env.TRACKING_DOMAIN.trim()}` : env.APP_URL
    ).replace(/\/$/, "");

    const trackingToken = rec.trackingId;
    const openTrackingOn = env.OPEN_TRACKING_ENABLED && campaign.trackingEnabled && !!trackingToken;
    const trackingUrl = openTrackingOn
      ? `${trackingBase}/api/tracking/open/${trackingToken}?s=${stepNumber}`
      : null;
    const ourMessageId =
      trackingToken && campaign.trackingEnabled
        ? followUpMessageId(trackingToken, stepNumber, fromEmail)
        : null;

    let linkRewriter: ((url: string) => string) | null = null;
    if (env.LINK_TRACKING_ENABLED && campaign.linkTrackingEnabled && trackingToken) {
      const token = trackingToken;
      linkRewriter = (linkUrl: string) => buildClickUrl(trackingBase, token, linkUrl, stepNumber);
    }

    // Threading chain: initial Message-ID + every prior sent step, in order.
    const priorSent = await prisma.followUpJob.findMany({
      where: { recipientId: rec.id, stepNumber: { lt: stepNumber }, status: "sent" },
      orderBy: { stepNumber: "asc" },
      select: { messageId: true },
    });
    // Threading chain: our own Message-IDs, reconstructible from the tracking
    // token rather than from whatever internal id the provider reported. The
    // chain is the initial email plus every PRIOR step actually sent, in order.
    const chain: string[] = [];
    if (trackingToken) chain.push(trackingMessageId(trackingToken, fromEmail));
    for (const p of priorSent) if (p.messageId) chain.push(p.messageId);
    const inReplyTo = chain.length > 0 ? chain[chain.length - 1] : null;
    const references = chain.length > 0 ? chain.join(" ") : null;
    const gmailThreadId =
      provider === "google" ? (rec.googleThreadId ?? null) : null;

    const message: MailMessage = {
      fromName,
      fromEmail,
      to: rec.recipient,
      subject,
      body,
      unsubscribeUrl: buildUnsubscribeUrl(userId, rec.recipient),
      signatureHtml,
      ...(trackingUrl ? { trackingUrl } : {}),
      ...(ourMessageId ? { messageId: ourMessageId } : {}),
      ...(inReplyTo ? { inReplyTo } : {}),
      ...(references ? { references } : {}),
      ...(gmailThreadId ? { threadId: gmailThreadId } : {}),
      ...(linkRewriter ? { linkRewriter } : {}),
    };

    const templateSnapshot: TemplateSnapshot = snapshotFromTemplate(tpl);

    // Test mode: process the queue exactly like live, but never call the provider.
    if (settings.sendMode === "test") {
      await markFollowUpSent(job.id, {
        subject,
        provider,
        mailboxId: rawAccount.id,
        messageId: ourMessageId,
        providerMessageId: "simulated",
        inReplyTo,
        templateSnapshot,
      });
      sendRateLimiter.recordSend(rawAccount.id);
      await incrementDailyCounter(provider, rawAccount.id, userId, { kind: "sent", count: 1 });
      await scheduleFollowUpStep({
        campaignId: campaign.id,
        recipientId: rec.id,
        stepNumber: stepNumber + 1,
        sentAt: new Date(),
      });
      processed++;
      continue;
    }

    let oauth: GmailOAuthClient | null = null;
    let microsoftAccessToken: string | null = null;
    try {
      if (provider !== "smtp") {
        if (provider === "microsoft") {
          const { accessToken, refreshedTokens } = await getAuthorizedMicrosoft(microsoftAccountData!);
          microsoftAccessToken = accessToken;
          if (refreshedTokens) {
            await prisma.microsoftAccount.update({
              where: { id: rawAccount.id },
              data: encryptMicrosoftTokens(refreshedTokens),
            });
          }
        } else {
          const { client, refreshedTokens } = await getAuthorizedOAuthClient(googleAccountData!);
          oauth = client;
          if (refreshedTokens) {
            await prisma.googleAccount.update({
              where: { id: rawAccount.id },
              data: {
                ...mergeStoredTokens(refreshedTokens, {
                  refreshTokenEncrypted: googleAccount!.refreshTokenEncrypted,
                }),
                status: "connected",
                statusMessage: null,
              },
            });
          }
        }
      }

      if (provider === "microsoft") {
        const sendFromEmail = microsoftAccount?.sendFromEmail?.trim() || undefined;
        await sendMicrosoftMail(microsoftAccessToken!, message, sendFromEmail ? { sendFromEmail } : undefined);
        await markFollowUpSent(job.id, {
          subject,
          provider,
          mailboxId: rawAccount.id,
          messageId: ourMessageId,
          providerMessageId: GRAPH_SENT_MARKER,
          inReplyTo,
          templateSnapshot,
        });
      } else if (provider === "smtp") {
        const dec = decryptSmtpCredentials({
          usernameEncrypted: smtpAccount!.usernameEncrypted,
          passwordEncrypted: smtpAccount!.passwordEncrypted,
        });
        const sendResult = await sendSmtpMail(
          {
            email: smtpAccount!.email,
            host: smtpAccount!.host,
            port: smtpAccount!.port,
            security: smtpAccount!.security as SmtpSecurity,
            username: dec.username,
            password: dec.password,
          },
          {
            to: message.to,
            subject,
            html: htmlBody(message),
            text: plainBody(message),
            fromName: message.fromName,
            ...(ourMessageId ? { messageId: ourMessageId } : {}),
            ...(inReplyTo ? { inReplyTo } : {}),
            ...(references ? { references } : {}),
          },
        );
        const sendSummary = summarizeSmtpSend(sendResult);
        if (sendSummary.rejectedCount > 0) {
          await recordSmtpRejection({
            userId,
            campaignId: campaign.id,
            recipientId: rec.id,
            mailboxId: smtpAccount!.id,
            attempts: attemptsUsed,
            response: sendResult.response,
          }).catch(() => undefined);
          throw new SmtpError(
            "INVALID_CONFIG",
            `SMTP server rejected ${sendSummary.rejectedCount} envelope recipient(s) for this message`,
          );
        }
        await markFollowUpSent(job.id, {
          subject,
          provider,
          mailboxId: rawAccount.id,
          messageId: ourMessageId,
          providerMessageId: sendSummary.messageId,
          inReplyTo,
          templateSnapshot,
        });
      } else {
        const result = await sendMessage(oauth!, message);
        await markFollowUpSent(job.id, {
          subject,
          provider,
          mailboxId: rawAccount.id,
          messageId: ourMessageId,
          providerMessageId: result.messageId,
          inReplyTo,
          templateSnapshot,
        });
      }

      await Promise.all([
        clearRateLimitState(provider, rawAccount.id),
        incrementDailyCounter(provider, rawAccount.id, userId, { kind: "sent", count: 1 }),
      ]);
      sendRateLimiter.recordSend(rawAccount.id);

      const sentAt = new Date();
      await scheduleFollowUpStep({
        campaignId: campaign.id,
        recipientId: rec.id,
        stepNumber: stepNumber + 1,
        sentAt,
      });
      processed++;
    } catch (err) {
      const decisionErr = decideSendError(err, attemptsUsed, {
        maxRetryAttempts: settings.maxRetryAttempts,
        baseRetryDelaySeconds: settings.baseRetryDelaySeconds,
        maxRetryDelaySeconds: settings.maxRetryDelaySeconds,
      });
      if (decisionErr.action === "schedule_retry" || decisionErr.action === "quota_backoff") {
        await prisma.followUpJob.updateMany({
          where: { id: job.id },
          data: {
            status: "pending",
            scheduledFor: new Date(Date.now() + decisionErr.retryAfterSeconds * 1000),
            leaseUntil: null,
            lastError: decisionErr.message,
          },
        });
      } else {
        await prisma.followUpJob.updateMany({
          where: { id: job.id },
          data: { status: "failed", leaseUntil: null, lastError: decisionErr.message },
        });
        await incrementDailyCounter(provider, rawAccount.id, userId, { kind: "failed", count: 1 });
      }
      // Only reachable in live mode: the test-mode branch above continues
      // before the provider is called, so this is always a real failure.
      console.error(`[followup] job ${job.id} attempt ${attemptsUsed} failed: ${decisionErr.message}`);
      processed++;
    }
  }

  return processed;
}

interface SentPatch {
  subject: string;
  provider: SendProvider;
  mailboxId: string;
  messageId: string | null;
  providerMessageId: string | null;
  inReplyTo: string | null;
  templateSnapshot: TemplateSnapshot;
}

async function markFollowUpSent(jobId: string, patch: SentPatch): Promise<void> {
  await prisma.followUpJob.updateMany({
    where: { id: jobId },
    data: {
      status: "sent",
      sentAt: new Date(),
      leaseUntil: null,
      lastError: null,
      subject: patch.subject,
      provider: patch.provider,
      mailboxId: patch.mailboxId,
      messageId: patch.messageId,
      providerMessageId: patch.providerMessageId,
      inReplyTo: patch.inReplyTo,
      templateSnapshot: patch.templateSnapshot as unknown as object,
    },
  });
}

export { sleep };
