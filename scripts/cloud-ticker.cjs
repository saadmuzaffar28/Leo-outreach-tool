/**
 * Local stopgap scheduler for the CLOUD (Vercel + Neon) deployment.
 *
 * WHAT IT IS
 * ----------
 * A tiny HTTP ticker. Every cycle it issues authenticated GETs at the three
 * /api/cron/* tick endpoints on the deployed app:
 *
 *     campaigns -> replies -> warmup
 *
 * It exists because the intended driver - GitHub Actions `schedule` - started
 * producing zero scheduled runs (workflow_dispatch works, the endpoints answer
 * 200, but the cron dispatcher never fires). See README-DEPLOY.md.
 *
 * WHY THIS IS SAFE ALONGSIDE GITHUB ACTIONS
 * -----------------------------------------
 * This process deliberately opens NO database connection. It cannot read the
 * local Postgres, cannot read Neon, cannot construct or claim a job, and cannot
 * send mail. It is a doorbell, not a sender.
 *
 * Every actual tick runs inside the Vercel app, which reads Neon only, so:
 *   - there is still exactly ONE database and ONE send pipeline;
 *   - overlapping or duplicated triggers are harmless, because the endpoints
 *     claim rows atomically with a lease before sending;
 *   - stopping this process can only cause UNDER-sending, never double-sending.
 *
 * This is why the "never run two schedulers" rule does not forbid it: that rule
 * exists to stop two *independent database copies* from each mailing, which
 * cannot happen from an HTTP request.
 *
 * CONFIG (read from .env, which is gitignored)
 *   TICKER_APP_URL   deployed base URL. Defaults to the Vercel app. Deliberately
 *                    NOT `APP_URL`, whose local value is a dead Cloudflare
 *                    tunnel URL used by the old LAN setup.
 *   CRON_SECRET      the same secret the Vercel routes gate on.
 *   TICKER_INTERVAL_MS  cadence; default 300000 (5 min), matching GitHub's.
 */
const path = require("path");
const dotenv = require("dotenv");

dotenv.config({ path: path.join(__dirname, "..", ".env") });

const BASE = (
  process.env.TICKER_APP_URL || "https://leo-outreach-tool.vercel.app"
).replace(/\/+$/, "");
const SECRET = process.env.CRON_SECRET;
const INTERVAL = Number(process.env.TICKER_INTERVAL_MS || 300000);
const TIMEOUT_MS = Number(process.env.TICKER_TIMEOUT_MS || 180000);

/** Campaign, replies and warm-up only. Verification is OFF on Vercel. */
const TICKS = ["campaigns", "replies", "warmup"];

const stamp = () => new Date().toISOString().slice(11, 19);

function log(line) {
  console.log(`[${stamp()}] ${line}`);
}

async function hit(name) {
  const url = `${BASE}/api/cron/${name}`;
  const started = Date.now();
  try {
    const res = await fetch(url, {
      method: "GET",
      headers: { Authorization: `Bearer ${SECRET}` },
      signal: AbortSignal.timeout(TIMEOUT_MS),
      cache: "no-store",
    });
    const body = (await res.text()).slice(0, 300);
    // 200 = tick ran. 401 = our secret does not match the deployment's.
    const flag = res.ok ? "ok" : res.status === 401 ? "AUTH" : "FAIL";
    log(
      `${name.padEnd(9)} ${flag} HTTP ${res.status} ${Date.now() - started}ms ${body}`,
    );
    return res.status;
  } catch (err) {
    log(`${name.padEnd(9)} ERROR ${Date.now() - started}ms ${err.message}`);
    return 0;
  }
}

async function cycle() {
  for (const name of TICKS) {
    const status = await hit(name);
    // An auth failure means the secret drifted; stop hammering for this cycle
    // rather than spamming 401s for the other two endpoints.
    if (status === 401) break;
  }
}

function scheduleNext() {
  setTimeout(async () => {
    try {
      await cycle();
    } catch (err) {
      log(`cycle failed: ${err.message}`);
    }
    scheduleNext();
  }, INTERVAL);
}

if (!SECRET) {
  console.error(
    `[${stamp()}] FATAL: CRON_SECRET is not set. Add it to .env, e.g.\n` +
      `  CRON_SECRET=<the value configured on Vercel>\n` +
      `The ticker will not start without it.`,
  );
  process.exit(1);
}

log(`cloud ticker starting: base=${BASE} interval=${INTERVAL}ms ticks=${TICKS.join(",")}`);
scheduleNext();
// Fire one cycle immediately so restarting PM2 resumes promptly rather than
// after a full interval of silence.
cycle();
