# Deploying Leo Outreach Tool to Vercel

This document covers running the app in the cloud so it is reachable at a URL
without this PC being on.

Read **"What cannot run on Vercel"** first — it explains the one feature that is
reduced in the cloud, so nothing comes as a surprise later.

---

## Architecture

The local deployment is a Next.js server plus **five long-lived PM2 processes**.
Vercel has no long-lived processes, so the split becomes:

| Local (PM2) | Cloud (Vercel) |
| --- | --- |
| `leo-outreach` — Next.js on :3010 | **Vercel Functions** (the whole app) |
| `leo-outreach-worker` — campaign sends | `GET /api/cron/campaigns` on a schedule |
| `leo-outreach-warmup` — mailbox warm-up | `GET /api/cron/warmup` on a schedule |
| `leo-outreach-reply` — reply/IMAP polling | `GET /api/cron/replies` on a schedule |
| `leo-outreach-verify` — verification queue | `GET /api/cron/verification` on a schedule |
| `leo-verifier` — Go sidecar on :8099 | **not portable** — see below |
| `LeoPostgres` — Windows service on :5438 | **Neon** (serverless Postgres) |

Each `/api/cron/*` endpoint performs exactly **one tick** of the corresponding
worker loop, then returns. The endpoints call the same functions the PM2
workers call, so the business logic is unchanged — only *who triggers it*
changes, from a `while` loop to an HTTP request.

Every tick is safe to run concurrently or twice: sends are claimed atomically
(`pending` → `sending` with a lease) before anything goes out.

### Timezone: the warm-up window is *server*-local

`WarmupMailboxSettings.warmupWindowStart/End` (documented as a "local-time HH:mm
window") is evaluated against the server clock. On this PC that meant Pakistan
time (UTC+5); Vercel's Node runtime is UTC and **Vercel reserves the `TZ`
environment variable**, so it cannot be overridden there. A window left as
`09:00–23:00` would therefore send from 14:00 to 04:00 Pakistan time. This
deployment stores `04:00–18:00`, the exact UTC equivalent of 09:00–23:00 in
Pakistan.

Anything else keyed to local hours follows the same rule — for example the SMS
analytics "by hour" chart now buckets in UTC.

---

## Read this before you enable the schedule: never run both schedulers

The local PM2 workers and the cloud cron endpoints **both send real mail**, and
they write to **two independent copies of the database** that cannot see each
other:

- Local workers send from **local Postgres** (`LeoPostgres` on :5438).
- Cloud ticks send from **Neon**.

Because the migration copied the *same* warm-up jobs, recipients and counters
into Neon, turning both on at once makes each copy immediately duplicate the
other's work. A prospect would get every warm-up message twice, and campaign
recipients could be mailed twice. That is a deliverability problem, not a
cosmetic one.

**Rule: exactly one *sender* may be live at any moment.**

To be precise about what counts: the danger is any process that **opens a
database and claims rows to send mail** — that is the local PM2 workers versus
the cloud ticks. A process that only issues HTTP requests at the cloud endpoints
does *not* qualify, because it holds no data to duplicate and cannot send
anything. It can only cause extra *triggering* of one tick, which is exactly what
the endpoints' atomic lease claim already makes safe. `leo-outreach-ticker` is
that kind of process (see Step 6).

| Phase | Local PM2 senders | GitHub Actions schedule | `leo-outreach-ticker` |
| --- | --- | --- | --- |
| Before cutover | running | not enabled | absent |
| Switching | **stop them first** | then enable | absent |
| Cloud-only | stopped or uninstalled | enabled | optional stopgap |

Stop the local senders before enabling any cloud trigger:

```bash
pm2 stop leo-outreach-worker leo-outreach-warmup leo-outreach-reply leo-outreach-verify
```

`leo-outreach` (the web server on :3010) can keep running if you still want the
LAN UI; it does not send mail on its own. To go back the other way, stop the
ticker and disable the workflow first, then `pm2 start ecosystem.config.cjs`.

> **The LAN UI is now a detached copy.** After cutover it is still wired to the
> **local** Postgres (`:5438`), while the cloud senders read **Neon**. Editing
> settings, campaigns or mailboxes in the `:3010` UI *will not* change what the
> cloud sends, and vice versa — the two databases no longer see each other.
> Treat **the Vercel URL as the app** for anything that affects sending. To make
> the LAN UI share one source of truth, point `.env` `DATABASE_URL` (and
> `DATABASE_URL_UNPOOLED`) at Neon and restart `leo-outreach`; to remove the
> ambiguity entirely, `pm2 stop leo-outreach` and use Vercel only.

---

## What cannot run on Vercel

### 1. The Go email-verification sidecar

`services/email-verifier` (the AfterShip engine) is a **persistent HTTP service
on loopback**. A serverless function has no loopback sibling, and Vercel cannot
host a long-running Go server.

Consequences:
- Leave `EMAIL_VERIFICATION_ENABLED=false` on Vercel. The engine classifies an
  unreachable service as *retryable*, so jobs would be retried forever and burn
  your retry budget for nothing.
- Verification is unaffected for anything already verified, and the
  `/api/cron/verification` endpoint still exists if you later move the sidecar
  to a host with a public URL (set `EMAIL_VERIFICATION_SERVICE_URL` to it).
- **The app degrades safely**: nothing crashes, the UI simply reports the
  verification feature as unavailable.

### 2. Send pacing is coarser

Locally, an in-process token bucket (`src/lib/rate-limiter.ts`) spaces sends
about 45 seconds apart. In serverless, each invocation is a fresh process, so
that bucket starts empty every time.

This is **not** a correctness problem — the daily cap (`DailySendCounter`) is in
the database and is unaffected, so a mailbox can never exceed its daily budget.
What changes is *smoothness*: pacing now follows the scheduler interval. That is
why the scheduler runs every 5 minutes rather than every minute.

### 3. Tracking-pixel and unsubscribe links must use the real domain

`APP_URL` builds unsubscribe links, the open-tracking pixel, and OAuth
redirects. Locally this is an **ephemeral Cloudflare Quick Tunnel** whose URL
changes on every restart. On Vercel it becomes your stable `*.vercel.app` (or
custom) domain, which is strictly better — but it must be set correctly or
unsubscribe links will point at a dead host.

---

## Prerequisites

- A Vercel account (Hobby is fine)
- This repo, **made public** (so the GitHub Actions scheduler is free — see below)
- Node 20+ and the Vercel CLI

---

## Step 1 — Log in and link the project

`vercel login` is interactive (it opens a browser), so run that one yourself:

```bash
npx vercel login
```

Everything after that can run non-interactively. Link this directory to a
project (this creates it on first run and connects the GitHub repo):

```bash
npx vercel link --yes --project leo-outreach-tool
```

This writes `.vercel/project.json` and a local `.env.local` holding a
`VERCEL_OIDC_TOKEN`. Both are gitignored; do not commit them.

## Step 2 — Provision the database (Neon)

Accept the Marketplace terms once, then provision. Note that `accept-terms` is a
subcommand of `integration`, not a top-level command:

```bash
npx vercel integration accept-terms neon --yes
npx vercel integration add neon
```

`add` creates the Neon project and injects the connection variables
(`DATABASE_URL`, `DATABASE_URL_UNPOOLED`, `POSTGRES_*`) into the Vercel project.
Confirm it landed:

```bash
npx vercel integration list
npx vercel env ls
```

If a long-running `add` is interrupted, check `vercel integration list` before
re-running: the resource is often created successfully and only the local
confirmation was lost.

**Which connection string to use.** The injected `DATABASE_URL` is the pooled
(`-pooler`) host. Keep it for the app: serverless functions open many
short-lived connections, and the pooler stops them exhausting the database's
connection limit. Use `DATABASE_URL_UNPOOLED` (the direct host) for migrations
and the data copy — Prisma's migration engine cannot go through PgBouncer.

Verified: Neon's pooled `DATABASE_URL` (including its `channel_binding=require`
parameter) works as-is with Prisma 5.22. No connection-string editing needed.

## Step 3 — Create the schema and migrate the data

Migrations are deliberately **not** part of the build command: running them on
every deploy is unsafe, and Neon's pooler makes `migrate deploy` unreliable.

Run them once from this machine, against Neon's **direct** (non-pooled) URL:

```bash
# Create all tables in the empty Neon database
DATABASE_URL="<neon direct url>" npx prisma migrate deploy

# Preview what would be copied from the local database (writes nothing)
DATABASE_URL_MIGRATE_SOURCE="<local url>" \
DATABASE_URL_MIGRATE_TARGET="<neon direct url>" \
  node scripts/migrate-to-neon.cjs

# The real copy
DATABASE_URL_MIGRATE_SOURCE="<local url>" \
DATABASE_URL_MIGRATE_TARGET="<neon direct url>" \
  node scripts/migrate-to-neon.cjs --apply
```

The script reads the foreign keys from the source catalog and sorts the tables
topologically, so a parent row is always written before the children that
reference it — you never hand-maintain an insert order. Rows go in multi-row
batches (a per-row loop is ~9,900 round trips over a WAN link and is unusably
slow), and everything is upserted by primary key, so the copy is safe to re-run
after a partial failure. Your local database is **only read**, never modified.

> **`TOKEN_ENCRYPTION_KEY` must be byte-identical in Vercel to the value in your
> local `.env`.** Stored SMTP/Google/Microsoft credentials are AES-encrypted with
> it. A different key means the migrated rows are undecryptable ciphertext and
> every mailbox must be reconnected by hand.

## Step 4 — Set environment variables

Copy the values from your local `.env` into Vercel. `DATABASE_URL` is already
supplied by the Neon integration — leave it alone.

| Variable | Value |
| --- | --- |
| `APP_URL` | your production URL, e.g. `https://leo-outreach-tool.vercel.app` |
| `SESSION_SECRET` | same as local |
| `TOKEN_ENCRYPTION_KEY` | **same as local, exactly** |
| `ADMIN_EMAIL` / `ADMIN_NAME` / `ADMIN_PASSWORD` | your login |
| `SENDER_NAME` | your From name |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | unchanged |
| `GOOGLE_REDIRECT_URI` | `https://<your-domain>/api/google/callback` |
| `MICROSOFT_CLIENT_ID` / `MICROSOFT_CLIENT_SECRET` | unchanged (blank if unused) |
| `MICROSOFT_TENANT_ID` | unchanged |
| `MICROSOFT_REDIRECT_URI` | `https://<your-domain>/api/auth/microsoft/callback` |
| `SEND_INTERVAL_SECONDS`, `POLL_INTERVAL_SECONDS`, `MAX_RETRIES`, `RETRY_BASE_DELAY_SECONDS` | unchanged |
| `X8_API_KEY` / `X8_SUBACCOUNT_ID` / `X8_WEBHOOK_AUTH` | unchanged (blank if unused) |
| `CRON_SECRET` | **new** — generate below |
| `EMAIL_VERIFICATION_ENABLED` | `false` (see "What cannot run") |
| `REPLY_SYNC_ENABLED` | `true` |
| `OPEN_TRACKING_ENABLED` | `true` |
| `LINK_TRACKING_ENABLED` | `false` unless you have turned on click tracking |

Two deliberate omissions:

- **`NODE_ENV`** — Vercel sets this to `production` itself.
- **`ALLOWED_ORIGINS`** — this exists only to trust extra loopback/LAN origins.
  Leave it unset in the cloud; `APP_URL` is trusted automatically.

Generate the cron secret:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
```

Push each value non-interactively (the dashboard works too):

```bash
npx vercel env add APP_URL production --value "https://<your-domain>" --force -y
npx vercel env add CRON_SECRET production --value "<the secret>" --force -y
```

Empty values are rejected by Vercel (`option requires argument: --value`). That
is expected for the optional integrations: the app's schema defaults each of
those to an empty string, so simply leave them off.

## Step 5 — Deploy

```bash
npx vercel deploy --prod
```

Note the production URL it prints, and make sure `APP_URL` matches it exactly.

## Step 6 — Schedule the workers

The repository contains `.github/workflows/outreach-cron.yml`. It fires the
campaign, reply and warm-up tick endpoints every 5 minutes.

Two repository properties decide whether the schedule runs at all:

- **GitHub only runs `schedule` triggers from the DEFAULT branch.** If your work
  lives on another branch, the cron silently never fires. Check **Settings →
  General → Default branch** (this deployment uses `master`).
- **Actions minutes are free only on a public repository** — see the cost note
  below.

Add these in **GitHub → Settings → Secrets and variables → Actions**:

| Kind | Name | Value |
| --- | --- | --- |
| Secret | `CRON_SECRET` | the value from Step 4 |
| Variable | `APP_URL` | `https://<your-domain>` (no trailing slash) |

Then make Vercel deploy from the branch you actually push to. **Vercel →
Project → Settings → Git → Production Branch** must name that branch (here:
`master`). It is fixed when the project is linked — to whatever the repository's
default branch was *at that moment* — and it does **not** follow later default
branch changes. If it names a stale branch such as `main`, pushes to `master`
only produce (protected) preview deployments and **production never updates**.
There is no REST API for this setting; it is dashboard-only.

Trigger the workflow once to confirm it works (**Actions → outreach-cron → Run
workflow**). Thereafter it runs on its own. The first *scheduled* run can lag
GitHub's scheduler; a green manual `workflow_dispatch` run proves the endpoints,
the secret and `APP_URL` are all correct, which is everything the schedule
itself depends on.

### If `schedule` never fires: `scripts/cloud-ticker.cjs`

**Status at the time of writing:** `workflow_dispatch` works and every tick
endpoint answers `200`, but GitHub produced **zero** `schedule` runs over two
hours — checked repeatedly, with the workflow on the default branch, repo public,
Actions enabled and healthy, and the cron line re-registered from an account-owned
author identity. This matches recurring 2026 reports of GitHub's cron dispatcher
stalling on individual repositories.

Left unattended that means **warm-up never resumes**, because the rows for each
day are only created by the first tick of that day.

So a local stopgap ticker is wired up as PM2 app `leo-outreach-ticker`. It issues
authenticated `GET`s at `campaigns`, `replies` and `warmup` every 5 minutes.

**Why this does not break the one-scheduler rule:** it never opens a database. It
cannot claim a job or send mail; it only rings the doorbell of the Vercel app,
which still reads Neon and still claims rows atomically. One database, one send
pipeline, duplicated triggers harmless by design. See `scripts/cloud-ticker.cjs`.

```bash
pm2 status leo-outreach-ticker     # online?
pm2 logs leo-outreach-ticker       # expect "ok HTTP 200" for each tick
pm2 stop leo-outreach-ticker       # once GitHub's schedule proves reliable
pm2 delete leo-outreach-ticker     # remove the stopgap entirely
```

Config lives in the gitignored `.env`:

| Variable | Meaning |
| --- | --- |
| `CRON_SECRET` | must equal the Vercel / GitHub secret (64 chars) |
| `TICKER_APP_URL` | deployed base URL; defaults to the Vercel app. Not `APP_URL`, whose local value is a dead Cloudflare tunnel URL |
| `TICKER_INTERVAL_MS` | cadence, default `300000` (5 min) |

`verification` is deliberately not ticked — `EMAIL_VERIFICATION_ENABLED=false`
on Vercel, and the Go sidecar does not exist there.

**Also important:** GitHub registers the cron from the commit that last changed
the `cron:` line, and that commit must be authored by a GitHub account with push
access. Commits from this checkout now use
`saadmuzaffar28 <320015074+saadmuzaffar28@users.noreply.github.com>`; if you push
from another machine, check `git config user.email` is a verified address on your
account first.

Then trigger it once by hand to confirm: **Actions → outreach-cron → Run
workflow**. All three steps must print `HTTP 200` and a JSON body.

### The ticker must survive a reboot (`scripts/pm2-autostart.cjs`)

`pm2 startup` does **not** work on this host — it exits with `Init system not
found`, and there is no PM2 service or scheduled task behind it. So a reboot
leaves the PM2 daemon running with an **empty process list**, and nothing prints
an error anywhere. The ticker is simply gone.

This is not hypothetical. On **2026-10-20** the machine rebooted at roughly
18:22 PKT the previous evening and warm-up silently degraded to whatever GitHub's
throttled cron happened to deliver:

| Day | Sent | Per mailbox (target 15) |
| --- | --- | --- |
| Oct 17 | 149 | ~15 ✓ |
| Oct 18 | 40 | 4 ✗ |
| Oct 19 | 40 | 4 ✗ |
| Oct 20, before the fix | 20 | 2 ✗ |

Mailboxes all still reported `enabled/running` with zero failures — the damage is
invisible from the app, which is what makes it dangerous.

The fix is the scheduled task **`LeoOutreach-PM2-Autostart`**: at logon it runs
`scripts/pm2-autostart.cjs`, which checks the live process list and calls
`pm2 resurrect` only when `leo-outreach`, `leo-verifier` or
`leo-outreach-ticker` is missing.

It is deliberately a guarded script rather than a bare `pm2 resurrect`, because
at-logon triggers can fire more than once (relogin, fast user switching, a manual
**Run**) and `resurrect` does not deduplicate — a second run would start a second
copy of every app and save the duplicates into the next dump.

```powershell
Get-ScheduledTask -TaskName "LeoOutreach-PM2-Autostart" | Select-Object State
schtasks /run /tn "LeoOutreach-PM2-Autostart"     # safe to run any time
Get-Content logs\pm2-autostart.log -Tail 5        # what it decided
Unregister-ScheduledTask -TaskName "LeoOutreach-PM2-Autostart" -Confirm:$false
```

Verified by killing the daemon (`pm2 kill`) and running the task — it logged
`missing from PM2 (...); running resurrect`, then `resurrect complete`. The
senders stayed stopped: the saved dump has them stopped on purpose, and this
script never starts them, so reviving the ticker cannot revive a second sender.

**Still not covered:** the task runs *at logon*, so if the PC reboots and nobody
signs in, nothing starts. Sleep/hibernate during the window is also unsolved —
Modern Standby pauses the ticker regardless. Either keep the machine awake
through `09:00–23:00` PKT, or move the schedule to Vercel Pro cron, which
removes this dependency entirely.

### Why 5 minutes, and why the repo must be public

GitHub bills a runner at a **1-minute minimum per job**, however fast it
finishes. Every 5 minutes is ~8,640 runner-minutes/month:

- **Public repo** — Actions minutes are free and unlimited. Costs nothing.
- **Private repo** — free allowance is 2,000 minutes/month, so this schedule
  overruns within about five days and then bills (~$70/month at list price).

If you ever make the repo private, either slow the schedule to hourly (bursty
sends), or drive the endpoints from a free external pinger (UptimeRobot,
cron-job.org) and delete the workflow. The endpoints accept the secret either as
`Authorization: Bearer <CRON_SECRET>` or as `?token=<CRON_SECRET>` for pingers
that cannot set headers.

## Step 7 — Update OAuth redirect URIs

OAuth providers validate the redirect URI exactly. Until you update it, "Connect
Gmail" / "Connect Outlook" will fail in the cloud.

- **Google Cloud Console → APIs & Services → Credentials → your OAuth client →
  Authorised redirect URIs**: add
  `https://<your-domain>/api/google/callback`
- **Microsoft Entra → your app → Authentication → Redirect URIs**: add
  `https://<your-domain>/api/auth/microsoft/callback`

Keep the old entries if you still want to use the local deployment.

---

## Verifying the deployment

```bash
# Should be 401 without the secret, 200 with it
curl -i https://<your-domain>/api/cron/campaigns
curl -i -H "Authorization: Bearer $CRON_SECRET" https://<your-domain>/api/cron/campaigns
```

A `401` on the first call is the correct and important result: it proves the
send pipeline is not open to the public internet.

Then open the app, log in, and check **Warm-up** and **Campaigns** render real
data from Neon (not empty), which confirms the migration and `DATABASE_URL`.

Finally, confirm the *schedule* itself is alive — a workflow that has only ever
run via `workflow_dispatch` means the cron never registered. In **Actions →
outreach-cron** the run list shows each run's trigger; you want **`schedule`**
entries appearing every ~5 minutes. If only `workflow_dispatch` rows appear
after ~30 minutes, re-check that the workflow file is on the **default** branch,
then push any commit to it to re-register the schedule.

## Going back to the local deployment

Nothing here changes local behaviour:
- `ecosystem.config.cjs` and the PM2 workers are untouched.
- The local database is only read during migration.
- The cron endpoints are inert locally — nothing calls them.

To return to local, stop the GitHub Actions workflow so it does not keep sending
from the cloud, otherwise **both** deployments will send mail against two
different databases.
