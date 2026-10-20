/**
 * PM2 auto-start guard, run by Windows Task Scheduler at logon.
 *
 * WHY THIS EXISTS
 * ---------------
 * This host has no working `pm2 startup` ("Init system not found"), so after a
 * reboot the PM2 daemon comes up with an EMPTY process list. On 2026-10-20 that
 * silently killed the cloud ticker for ~18 hours, which starved mailbox warm-up
 * down to 2 sends per mailbox instead of 15.
 *
 * WHY IT IS A SCRIPT AND NOT JUST `pm2 resurrect`
 * -----------------------------------------------
 * Task Scheduler at-logon tasks can fire more than once (relogin, fast user
 * switching, a manual "Run"), and `pm2 resurrect` does not treat an existing
 * process as a duplicate -- a second run can start a SECOND copy of every app.
 * A second `leo-outreach-ticker` is harmless (it only issues HTTP GETs), but a
 * second *web server* or a second anything holding a port is not, and PM2 would
 * then save the duplicates into the next dump.
 *
 * So this checks the live process list first and only resurrects when the
 * expected set is not already running. Running it any number of times is safe.
 *
 * It deliberately does NOT start the local mail senders. The saved dump has
 * them stopped on purpose: the cloud (Vercel + Neon) is the single sender.
 */
const { execFileSync } = require("child_process");
const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const LOG = path.join(ROOT, "logs", "pm2-autostart.log");

/**
 * Invoke PM2's JS entry point with the same node that is running this script.
 * Going through the `pm2.cmd` shim instead would mean spawning `cmd.exe /c` and
 * fighting its quoting rules; this has no shell involved at all.
 */
const NODE = process.execPath;
const PM2_BIN = path.join(path.dirname(NODE), "node_modules", "pm2", "bin", "pm2");

/** Must be online after a restore. Senders are intentionally absent. */
const EXPECTED_ONLINE = ["leo-outreach", "leo-verifier", "leo-outreach-ticker"];

function log(line) {
  const stamp = new Date().toISOString();
  const text = `[${stamp}] ${line}\n`;
  try {
    fs.appendFileSync(LOG, text);
  } catch {
    /* logging must never break startup */
  }
  process.stdout.write(text);
}

/** Live process list, or [] when the daemon is down / output is unparseable. */
function list() {
  try {
    const out = execFileSync(NODE, [PM2_BIN, "jlist"], {
      encoding: "utf8",
      timeout: 60000,
      windowsHide: true,
      maxBuffer: 32 * 1024 * 1024,
    });
    const start = out.indexOf("[");
    if (start < 0) return [];
    return JSON.parse(out.slice(start));
  } catch (err) {
    log(`jlist failed: ${err.message.split("\n")[0]}`);
    return [];
  }
}

// Give the session a moment to settle before touching PM2.
const delayMs = Number(process.env.PM2_AUTOSTART_DELAY_MS || 10000);
if (delayMs > 0) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delayMs);
}

const apps = list();
const online = new Set(
  apps.filter((a) => a && a.pm2_env && a.pm2_env.status === "online").map((a) => a.name),
);

const missing = EXPECTED_ONLINE.filter((n) => !online.has(n));
if (missing.length === 0) {
  log(`nothing to do — already online: ${EXPECTED_ONLINE.join(", ")}`);
  process.exit(0);
}

log(`missing from PM2 (${missing.join(", ")}); running resurrect`);
try {
  execFileSync(NODE, [PM2_BIN, "resurrect"], {
    cwd: ROOT,
    stdio: "inherit",
    timeout: 180000,
    windowsHide: true,
  });
} catch (err) {
  log(`resurrect failed: ${err.message.split("\n")[0]}`);
  process.exit(1);
}

const after = new Set(
  list().filter((a) => a && a.pm2_env && a.pm2_env.status === "online").map((a) => a.name),
);
const stillMissing = EXPECTED_ONLINE.filter((n) => !after.has(n));
if (stillMissing.length) {
  log(`WARNING: still missing after resurrect: ${stillMissing.join(", ")}`);
  process.exit(1);
}
log(`resurrect complete — online: ${[...after].sort().join(", ")}`);
