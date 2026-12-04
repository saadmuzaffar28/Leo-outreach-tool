import { prisma } from "@/lib/prisma";
import { getSession } from "@/lib/auth";
import { assertSameOrigin, badRequest, forbidden, jsonResponse } from "@/lib/http";
import { classifySmtpError, encryptSmtpCredentials, SmtpError, testSmtpConnection, type SmtpSecurity } from "@/lib/smtp";
import { cleanPassword, defaultServers, type BulkMailboxRow } from "@/lib/smtp-bulk";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

const MAX_ROWS = 100;

interface RowResult {
  email: string;
  result: "updated" | "created" | "failed";
  error?: string;
}

/**
 * POST /api/smtp/accounts/bulk — { rows: BulkMailboxRow[] }
 * Live-tests each login and saves it (encrypted) only when it works.
 * Passwords are never returned or logged.
 */
export async function POST(req: Request) {
  if (!assertSameOrigin(req)) return forbidden();
  const session = await getSession();
  if (!session) return forbidden();
  let body: { rows?: unknown };
  try {
    body = await req.json();
  } catch {
    return badRequest("Invalid JSON body");
  }
  if (!Array.isArray(body.rows) || body.rows.length === 0) return badRequest("rows is required");
  if (body.rows.length > MAX_ROWS) return badRequest(`At most ${MAX_ROWS} mailboxes per upload`);

  const rows: BulkMailboxRow[] = [];
  for (const raw of body.rows as Record<string, unknown>[]) {
    const email = String(raw?.email ?? "").trim().toLowerCase();
    const password = String(raw?.password ?? "");
    if (!email.includes("@") || !password) continue;
    const port = (v: unknown) => (Number.isInteger(Number(v)) && Number(v) > 0 && Number(v) < 65536 ? Number(v) : undefined);
    rows.push({
      email,
      password,
      username: raw.username ? String(raw.username).trim() : undefined,
      smtpHost: raw.smtpHost ? String(raw.smtpHost).trim() : undefined,
      smtpPort: port(raw.smtpPort),
      imapHost: raw.imapHost ? String(raw.imapHost).trim() : undefined,
      imapPort: port(raw.imapPort),
    });
  }
  if (rows.length === 0) return badRequest("No rows had both an email and a password");

  const existing = await prisma.smtpAccount.findMany({ where: { userId: session.sub } });
  const byEmail = new Map(existing.map((a) => [a.email.toLowerCase(), a]));

  const results: RowResult[] = [];
  // A few at a time: fast enough for a handful of mailboxes, polite to the server.
  const queue = [...rows];
  async function worker() {
    for (let row = queue.shift(); row; row = queue.shift()) results.push(await connectOne(session!.sub, row, byEmail.get(row.email)));
  }
  await Promise.all([worker(), worker(), worker()]);

  const order = new Map(rows.map((r, i) => [r.email, i]));
  results.sort((a, b) => (order.get(a.email) ?? 0) - (order.get(b.email) ?? 0));
  return jsonResponse({
    results,
    connected: results.filter((r) => r.result !== "failed").length,
    failed: results.filter((r) => r.result === "failed").length,
  });
}

async function connectOne(
  userId: string,
  row: BulkMailboxRow,
  account: Awaited<ReturnType<typeof prisma.smtpAccount.findMany>>[number] | undefined,
): Promise<RowResult> {
  const defaults = defaultServers();
  const host = row.smtpHost ?? account?.host ?? defaults.smtpHost;
  const port = row.smtpPort ?? (row.smtpHost ? 465 : account?.port ?? defaults.smtpPort);
  const security: SmtpSecurity = port === 465 ? "ssl" : port === 587 ? "starttls" : ((account?.security as SmtpSecurity) ?? "ssl");
  const username = row.username ?? row.email;
  const password = cleanPassword(row.password);

  try {
    await testSmtpConnection({ email: row.email, username, password, host, port, security });
  } catch (err) {
    const e = err instanceof SmtpError ? err : classifySmtpError(err);
    if (account) {
      await prisma.smtpAccount.update({
        where: { id: account.id },
        data: { lastTestedAt: new Date(), lastTestError: e.userMessage },
      });
    }
    return { email: row.email, result: "failed", error: `${e.userMessage} (${e.code})` };
  }

  const enc = encryptSmtpCredentials({ email: row.email, host, port, security, username, password });
  // IMAP uses the same login: clear any separate (now stale) IMAP credentials.
  const imap = {
    imapHost: row.imapHost ?? account?.imapHost ?? defaults.imapHost,
    imapPort: row.imapPort ?? account?.imapPort ?? 993,
    imapUsernameEncrypted: null,
    imapPasswordEncrypted: null,
    imapLastTestError: null,
  };
  if (account) {
    await prisma.smtpAccount.update({
      where: { id: account.id },
      data: {
        host,
        port,
        security,
        usernameEncrypted: enc.usernameEncrypted,
        passwordEncrypted: enc.passwordEncrypted,
        status: "connected",
        lastTestedAt: new Date(),
        lastTestError: null,
        ...imap,
      },
    });
    return { email: row.email, result: "updated" };
  }
  await prisma.smtpAccount.create({
    data: {
      userId,
      email: row.email,
      host,
      port,
      security,
      usernameEncrypted: enc.usernameEncrypted,
      passwordEncrypted: enc.passwordEncrypted,
      status: "connected",
      lastTestedAt: new Date(),
      ...imap,
    },
  });
  return { email: row.email, result: "created" };
}
