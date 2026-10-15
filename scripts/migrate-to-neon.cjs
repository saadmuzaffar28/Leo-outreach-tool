/**
 * One-shot data migration: local Windows Postgres -> cloud Postgres (Neon).
 *
 * WHY A ROW COPY AND NOT pg_dump
 * ------------------------------
 * `pg_dump` is not on this machine's PATH (Postgres runs as the LeoPostgres
 * service with only its data directory present), so a programmatic copy is
 * both simpler and portable to any host.
 *
 * WHAT IT DOES
 * ------------
 *   1. Assumes the TARGET schema already exists. Create it first with:
 *        npx prisma migrate deploy        (DATABASE_URL = Neon)
 *   2. Reads every table from the SOURCE.
 *   3. Orders the tables by their real foreign keys (read from the catalog),
 *      so a parent row is always written before the child that references it.
 *      This is derived, never hand-maintained.
 *   4. Copies rows in multi-row INSERT batches — a per-row loop is ~9000
 *      round trips over a WAN link and is unusably slow.
 *   5. Upserts by primary key, so re-running after a partial failure is safe.
 *
 * GUARDRAILS
 * ----------
 *   - Refuses to run unless both DATABASE_URL_MIGRATE_SOURCE and
 *     DATABASE_URL_MIGRATE_TARGET are set, and they differ.
 *   - `--apply` is required to write anything; without it this is a dry run
 *     that prints the resolved order and the row counts. That makes the first
 *     invocation a harmless preview.
 *   - Primary keys are copied explicitly (they are plain cuid strings in this
 *     schema), and `updatedAt` is preserved rather than re-stamped.
 *   - A failed table is reported and the run continues, so one bad table does
 *     not hide the state of the rest.
 *
 * USAGE
 *   node scripts/migrate-to-neon.cjs            # dry run: order + counts
 *   node scripts/migrate-to-neon.cjs --apply    # actually copy
 */
const { readFileSync, existsSync } = require("node:fs");
const path = require("node:path");
const { Client } = require("pg");

const ROOT = path.resolve(__dirname, "..");
const APPLY = process.argv.includes("--apply");

// Load .env manually — `dotenv/config` would only read DATABASE_URL, and we
// need the two explicit override vars below to be authoritative.
function loadDotEnv(file) {
  const p = path.join(ROOT, file);
  if (!existsSync(p)) return;
  for (const raw of readFileSync(p, "utf8").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if (val.startsWith('"') && val.endsWith('"')) val = val.slice(1, -1);
    if (!(key in process.env)) process.env[key] = val;
  }
}
loadDotEnv(".env");

const SOURCE_URL = process.env.DATABASE_URL_MIGRATE_SOURCE ?? "";
const TARGET_URL = process.env.DATABASE_URL_MIGRATE_TARGET ?? process.env.DATABASE_URL_MIGRATE_NEW ?? "";

function die(msg) {
  console.error(`\n[migrate] ${msg}\n`);
  process.exit(1);
}

if (!SOURCE_URL) die("DATABASE_URL_MIGRATE_SOURCE is required (your local :5438 URL).");
if (!TARGET_URL) die("DATABASE_URL_MIGRATE_TARGET is required (the Neon connection string).");
if (SOURCE_URL === TARGET_URL) die("Source and target URLs are identical — refusing to copy a database onto itself.");

/**
 * Tables that hold the credential material which, if lost, would force the
 * operator to re-enter every mailbox password by hand.
 *
 * TOKEN_ENCRYPTION_KEY MUST stay byte-identical between the local .env and
 * Vercel, or these rows become undecryptable ciphertext.
 */
const CRITICAL_TABLES = new Set(["SmtpAccount", "GoogleAccount", "MicrosoftAccount", "WarmupMailboxSettings"]);

/** Postgres bind-parameter ceiling is 65535; stay well clear of it. */
const MAX_PARAMS_PER_INSERT = 30000;

function quoteIdent(name) {
  return `"${name.replace(/"/g, '""')}"`;
}

/** Public-schema table names (Prisma's own bookkeeping table excluded). */
async function listTables(client) {
  const res = await client.query(
    `SELECT c.relname AS name
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public'
        AND c.relkind = 'r'
        AND c.relname NOT LIKE '\\_prisma%' ESCAPE '\\'
      ORDER BY c.relname`,
  );
  return res.rows.map((r) => r.name);
}

/** child -> Set(parent), read from the catalog; self-references ignored. */
async function foreignKeys(client) {
  const res = await client.query(
    `SELECT ch.relname AS child, pa.relname AS parent
       FROM pg_constraint con
       JOIN pg_class ch ON ch.oid = con.conrelid
       JOIN pg_class pa ON pa.oid = con.confrelid
       JOIN pg_namespace n ON n.oid = ch.relnamespace
      WHERE con.contype = 'f' AND n.nspname = 'public'`,
  );
  const map = new Map();
  for (const { child, parent } of res.rows) {
    if (child === parent) continue;
    if (!map.has(child)) map.set(child, new Set());
    map.get(child).add(parent);
  }
  return map;
}

/**
 * Stable topological sort of the tables. Ties (tables with no relation to each
 * other) are broken alphabetically so the order is deterministic across runs.
 * A genuine FK cycle would be unresolvable this way, so the remainder is
 * appended in name order and the per-table error reporting surfaces it.
 */
function topoSort(tables, fks) {
  const inSet = new Set(tables);
  const remaining = new Set(tables);
  const done = new Set();
  const out = [];
  while (remaining.size > 0) {
    const ready = [...remaining]
      .filter((t) => [...(fks.get(t) ?? [])].every((p) => !inSet.has(p) || done.has(p)))
      .sort();
    if (ready.length === 0) {
      out.push(...[...remaining].sort());
      break;
    }
    for (const t of ready) {
      out.push(t);
      remaining.delete(t);
      done.add(t);
    }
  }
  return out;
}

async function columnsOf(client, table) {
  const res = await client.query(
    `SELECT a.attname AS name
       FROM pg_attribute a
       JOIN pg_class c ON c.oid = a.attrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public'
        AND c.relname = $1
        AND a.attnum > 0
        AND NOT a.attisdropped
      ORDER BY a.attnum`,
    [table],
  );
  return res.rows.map((r) => r.name);
}

async function primaryKeyOf(client, table) {
  const res = await client.query(
    `SELECT a.attname AS name
       FROM pg_index i
       JOIN pg_class c ON c.oid = i.indrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = ANY(i.indkey)
      WHERE n.nspname = 'public'
        AND c.relname = $1
        AND i.indisprimary
      ORDER BY array_position(i.indkey, a.attnum)`,
    [table],
  );
  return res.rows.map((r) => r.name);
}

/** Copy one table in batches. Returns { copied, failed }. */
async function copyTable(src, dst, table, targetTables) {
  if (!targetTables.has(table)) return { copied: 0, failed: "table missing in target" };

  const cols = await columnsOf(src, table);
  if (cols.length === 0) return { copied: 0, failed: "no columns" };

  const pks = await primaryKeyOf(src, table);
  const { rows } = await src.query(`SELECT * FROM ${quoteIdent(table)}`);
  if (rows.length === 0) return { copied: 0, failed: null };

  const batchSize = Math.max(1, Math.floor(MAX_PARAMS_PER_INSERT / cols.length));
  const upsert =
    pks.length > 0 && pks.every((k) => cols.includes(k))
      ? (() => {
          const sets = cols
            .filter((c) => !pks.includes(c))
            .map((c) => `${quoteIdent(c)} = EXCLUDED.${quoteIdent(c)}`)
            .join(", ");
          return ` ON CONFLICT (${pks.map(quoteIdent).join(", ")}) DO ${sets ? `UPDATE SET ${sets}` : "NOTHING"}`;
        })()
      : "";

  let copied = 0;
  try {
    for (let start = 0; start < rows.length; start += batchSize) {
      const batch = rows.slice(start, start + batchSize);
      const params = [];
      const tuples = [];
      for (const row of batch) {
        const parts = [];
        for (const c of cols) {
          params.push(row[c] === undefined ? null : row[c]);
          parts.push(`$${params.length}`);
        }
        tuples.push(`(${parts.join(", ")})`);
      }
      const sql =
        `INSERT INTO ${quoteIdent(table)} (${cols.map(quoteIdent).join(", ")}) ` +
        `VALUES ${tuples.join(", ")}${upsert}`;
      await dst.query(sql, params);
      copied += batch.length;
    }
  } catch (e) {
    return { copied, failed: e.message };
  }
  return { copied, failed: null };
}

async function main() {
  const src = new Client({ connectionString: SOURCE_URL });
  const dst = new Client({ connectionString: TARGET_URL });
  await src.connect();
  await dst.connect();

  try {
    const ver = await src.query("SELECT current_setting('server_version') AS v");
    console.log(`[migrate] source postgres ${ver.rows[0].v}`);
    const tver = await dst.query("SELECT current_setting('server_version') AS v");
    console.log(`[migrate] target postgres ${tver.rows[0].v}`);

    // Target must already have the Prisma schema. An empty database here means
    // `prisma migrate deploy` was not run against the Neon URL.
    const targetTables = new Set(await listTables(dst));
    if (targetTables.size === 0) {
      die("Target database has no tables. Run `npx prisma migrate deploy` with DATABASE_URL set to Neon first.");
    }

    const sourceTables = await listTables(src);
    const missing = sourceTables.filter((t) => !targetTables.has(t));
    if (missing.length > 0) {
      die(
        `Target schema is missing ${missing.length} table(s): ${missing.join(", ")}. ` +
          "Run prisma migrate deploy against Neon.",
      );
    }

    const order = topoSort(await listTables(src), await foreignKeys(src));

    const counts = new Map();
    for (const t of order) {
      const { rows } = await src.query(`SELECT count(*)::int AS n FROM ${quoteIdent(t)}`);
      counts.set(t, rows[0].n);
    }

    console.log(`\n[migrate] ${targetTables.size} tables in target; resolved insert order:`);

    if (!APPLY) {
      order.forEach((t, i) => {
        const n = counts.get(t);
        const tag = CRITICAL_TABLES.has(t) ? "   <-- credentials" : "";
        console.log(`  ${String(i + 1).padStart(2)}. ${String(n).padStart(6)}  ${t}${tag}`);
      });
      const total = [...counts.values()].reduce((a, b) => a + b, 0);
      const nonEmpty = [...counts.values()].filter(Boolean).length;
      console.log(`\n[migrate] Would copy ${total} row(s) across ${nonEmpty} non-empty table(s).`);
      console.log("[migrate] DRY RUN — nothing written. Re-run with --apply to copy.");
      return;
    }

    let total = 0;
    let tablesDone = 0;
    const failures = [];
    const critical = [];

    for (const table of order) {
      const n = counts.get(table);
      if (n === 0) continue;

      const { copied, failed } = await copyTable(src, dst, table, targetTables);
      total += copied;
      tablesDone++;

      const tag = CRITICAL_TABLES.has(table) ? "   <-- credentials" : "";
      if (failed) {
        failures.push([table, failed]);
        console.log(`  !! ${String(copied).padStart(6)}/${String(n).padEnd(6)}  ${table}${tag}  ${failed}`);
      } else {
        console.log(`  ok ${String(copied).padStart(6)}/${String(n).padEnd(6)}  ${table}${tag}`);
      }
      if (CRITICAL_TABLES.has(table) && !failed) critical.push({ table, rows: copied });
    }

    console.log(`\n[migrate] Copied ${total} row(s) across ${tablesDone} table(s).`);

    if (critical.length > 0) {
      console.log("\n[migrate] Credential-bearing rows migrated:");
      for (const c of critical) console.log(`  - ${c.table}: ${c.rows}`);
      console.log("\n  TOKEN_ENCRYPTION_KEY must be IDENTICAL in Vercel, or these cannot be decrypted.");
    }

    if (failures.length > 0) {
      console.log(`\n[migrate] ${failures.length} table(s) FAILED:`);
      for (const [t, why] of failures) console.log(`  - ${t}: ${why}`);
      process.exitCode = 1;
    }
  } finally {
    await src.end().catch(() => {});
    await dst.end().catch(() => {});
  }
}

main().catch((e) => {
  console.error("[migrate] failed:", e.message);
  process.exit(1);
});
