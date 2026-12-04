/**
 * Bulk mailbox credentials from a CSV (e.g. a Zapmail "App passwords" export).
 *
 * The CSV is parsed in the browser into {email, password, ...} rows and posted
 * to /api/smtp/accounts/bulk. Each row is live-tested against the mail server;
 * only rows that log in are saved (encrypted). Existing mailboxes keep their
 * campaigns, signature and history — only the login changes.
 */

export interface BulkMailboxRow {
  email: string;
  password: string;
  username?: string;
  smtpHost?: string;
  smtpPort?: number;
  imapHost?: string;
  imapPort?: number;
}

/** Minimal RFC-4180 CSV parser (quoted fields, escaped quotes, CRLF). */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  const src = text.replace(/^﻿/, "");
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (quoted) {
      if (c === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") {
      row.push(field);
      field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && src[i + 1] === "\n") i++;
      row.push(field);
      if (row.some((v) => v.trim() !== "")) rows.push(row);
      row = [];
      field = "";
    } else field += c;
  }
  row.push(field);
  if (row.some((v) => v.trim() !== "")) rows.push(row);
  return rows;
}

const norm = (h: string) => h.toLowerCase().replace(/[^a-z0-9]/g, "");

function findCol(headers: string[], ...candidates: string[]): number {
  const hs = headers.map(norm);
  for (const c of candidates) {
    const i = hs.indexOf(norm(c));
    if (i >= 0) return i;
  }
  return -1;
}

/**
 * Turn a CSV into mailbox rows. Column names are matched loosely so exports
 * from different providers work: an app-password column wins over a plain
 * password column (Google needs the app password for SMTP/IMAP).
 */
export function rowsFromCsv(text: string): { rows: BulkMailboxRow[]; error?: string } {
  const table = parseCsv(text);
  if (table.length < 2) return { rows: [], error: "The file has no data rows." };
  const headers = table[0];
  const emailCol = findCol(headers, "email", "emailaddress", "mailbox", "mailboxemail", "username", "user", "login");
  const passCol = findCol(headers, "apppassword", "apppass", "smtppassword", "imappassword", "password", "pass");
  if (emailCol < 0 || passCol < 0) {
    return { rows: [], error: `Could not find an email column and a password column. Columns found: ${headers.join(", ")}` };
  }
  const userCol = findCol(headers, "smtpusername", "smtpuser", "username");
  const smtpHostCol = findCol(headers, "smtphost", "smtpserver");
  const smtpPortCol = findCol(headers, "smtpport");
  const imapHostCol = findCol(headers, "imaphost", "imapserver");
  const imapPortCol = findCol(headers, "imapport");
  const rows: BulkMailboxRow[] = [];
  for (const r of table.slice(1)) {
    const email = (r[emailCol] ?? "").trim().toLowerCase();
    const password = (r[passCol] ?? "").trim();
    if (!email.includes("@") || !password) continue;
    const username = userCol >= 0 && userCol !== emailCol ? (r[userCol] ?? "").trim() : "";
    const num = (i: number) => (i >= 0 && /^\d+$/.test((r[i] ?? "").trim()) ? Number(r[i].trim()) : undefined);
    rows.push({
      email,
      password,
      username: username || undefined,
      smtpHost: smtpHostCol >= 0 ? (r[smtpHostCol] ?? "").trim() || undefined : undefined,
      smtpPort: num(smtpPortCol),
      imapHost: imapHostCol >= 0 ? (r[imapHostCol] ?? "").trim() || undefined : undefined,
      imapPort: num(imapPortCol),
    });
  }
  if (rows.length === 0) return { rows, error: "No rows had both an email and a password." };
  return { rows };
}

/** Google app passwords are shown as "abcd efgh ijkl mnop"; the spaces are not part of it. */
export function cleanPassword(password: string): string {
  const compact = password.replace(/\s+/g, "");
  return /^[a-z]{16}$/i.test(compact) ? compact : password;
}

/** Google Workspace servers, used when the CSV does not name any. */
export function defaultServers(): { smtpHost: string; smtpPort: number; imapHost: string } {
  return { smtpHost: "smtp.gmail.com", smtpPort: 465, imapHost: "imap.gmail.com" };
}
