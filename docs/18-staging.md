# 18 — Staging environment (Vercel + a server + Supabase Postgres)

> Until December 2026 the API and the simulated tables ran on Fly.io. Never run a second copy of them on this database: two simulators rotate each other's table keys. The API address is built into the mobile apps, so installed builds that still use the old one must be replaced with a new build (`apps/mobile/README.md`).

Staging runs the real product against **simulated tables**:
- real money stays **off** (`modes_enabled`);
- physical-table play stays **disabled**;
- `NODE_ENV=production`, so staging behaves like production. The sandbox KYC, payment and purchase rails answer `503 provider_not_configured`, and everything else runs on free chips.

```
 players / team ──▶ Vercel ── preflop-staging-web      (website + player app)
                          ├─ preflop-staging-console  (PreFlop team, clubs, partners, organizers, agents)
                          └─ preflop-staging-table    (club tablet)
                                      │ HTTPS + WebSocket
                                      ▼
                   Server ── Caddy (TLS) ──▶ api  (API + worker)  ───────▶ Supabase Postgres (eu-central-1)
                                             sim  (5 simulated tables) ─▲  (direct endpoint, TLS)
```

| Piece | Where | Defined in |
|---|---|---|
| API and worker | Container `api` on `srv2200536.hstgr.cloud`, behind Caddy | `deploy/vps/compose.yml`, Dockerfile target `api` |
| Simulated tables | Container `sim` beside it, no public port | `deploy/vps/compose.yml`, Dockerfile target `sim` |
| Website and player app, console, club tablet | Vercel projects `preflop-staging-{web,console,table}` | `apps/*/vercel.json` |
| Database | Supabase Postgres, region `eu-central-1`: database `preflop_staging` (role `preflop_staging`) inside an existing project | migrations run on API start (advisory lock) |

## One-time setup (owner)

1. **Supabase Postgres** (staging moved here on 4 Oct 2026, when the Neon free-plan quota ran out: the worker polled the database every second around the clock; it now polls every 5 s while idle and every second only while there is work)
   1. In an existing Supabase project (eu-central-1), create a login role and a database it owns: `create role preflop_staging login password '<40 random hex chars>' connection limit 40; grant preflop_staging to postgres; create database preflop_staging owner preflop_staging;`.
   2. Use the **direct** connection, not the pooler: `postgres://preflop_staging:<password>@db.<ref>.supabase.co:5432/preflop_staging?sslmode=verify-full`. The direct host is IPv6-only, so the server needs IPv6 and the containers' network has it enabled (`enable_ipv6` in `compose.yml`); the pooler (Supavisor) drops the session settings and advisory locks the API relies on.
   3. Supabase signs the database certificate with its own CA, so `deploy/supabase-ca.crt` (Supabase Root 2021 CA, from the project's Database settings → SSL) is copied into the image and `compose.yml` points `NODE_EXTRA_CA_CERTS` at it; `verify-full` then checks the certificate and the host name. The API refuses a remote database without TLS.
2. **The server** (Ubuntu 24.04, root shell, from a checkout of `main`). It may run other services: PreFlop's containers are capped at 512 MB and one CPU each, and the API listens on loopback only.
   1. Install Docker: `apt install docker.io docker-compose-v2`.
   2. Install the deploy script and the compose file. A deploy compares them with its commit and stops when they differ, so **repeat this step whenever `deploy/vps/deploy.sh` or `deploy/vps/compose.yml` changes**:
      ```sh
      install -d -m 755 /opt/preflop
      install -m 755 deploy/vps/deploy.sh /opt/preflop/deploy.sh
      install -m 644 deploy/vps/compose.yml /opt/preflop/compose.yml
      ```
   3. Create the deploy login. Its key can run `deploy.sh` and nothing else (no shell, no forwarding):
      ```sh
      ssh-keygen -t ed25519 -N '' -C preflop-staging-deploy -f preflop-deploy   # on your own machine
      useradd --system --create-home --shell /bin/sh preflop-deploy
      echo 'preflop-deploy ALL=(root) NOPASSWD: /opt/preflop/deploy.sh *' > /etc/sudoers.d/preflop-deploy
      chmod 440 /etc/sudoers.d/preflop-deploy && visudo -c
      install -d -m 700 -o preflop-deploy -g preflop-deploy ~preflop-deploy/.ssh
      # ~preflop-deploy/.ssh/authorized_keys, one line, with the contents of preflop-deploy.pub at the end:
      # restrict,command="sudo -n /opt/preflop/deploy.sh \"$SSH_ORIGINAL_COMMAND\"" ssh-ed25519 AAAA…
      ```
   4. Add the site in `deploy/vps/Caddyfile` to the server's Caddy configuration, `caddy validate` it, and reload Caddy (restart it when its admin endpoint is off). Caddy gets the certificate itself. When other sites in that file use `bind`, give this one the same.
   5. Add the GitHub repository secrets (Settings → Secrets and variables → Actions):

      | Secret | Value |
      |---|---|
      | `VPS_SSH_KEY` | The private key from step 3. Delete the local copy afterwards |
      | `VPS_KNOWN_HOSTS` | `srv2200536.hstgr.cloud` followed by the server's `/etc/ssh/ssh_host_ed25519_key.pub`, read on the server itself |
      | `DATABASE_URL` | The connection string of step 1 (the backup workflow uses it too) |
      | `ADMIN_EMAIL`, `ADMIN_PASSWORD` | Needed only for the first console admin, which the simulator creates; without them the accounts already in the database stay. The password needs 12+ characters, 3 of lowercase / uppercase / digits / symbols and no common word; the simulator refuses to start on a weaker one. Re-seeding keeps the password already in the database and only follows `ADMIN_EMAIL` |
      | `MFA_ENCRYPTION_KEY` | Recommended: encrypts authenticator secrets at rest (`openssl rand -base64 32`). **If staging already ran with a key, it must be that same key.** Keep a copy in the password manager: without it, accounts with 2FA cannot sign in until an administrator resets their second factor. The server refuses a deploy with a malformed key, or one that drops or changes the key it has, which it keeps in `/etc/preflop/mfa-key` from the first deploy with one, even a failed deploy |
      | `JEV_API_KEY`, `SMTP_URL`, `MAIL_FROM` | Optional (docs/20; README, *Running in production*). The **Jev check** workflow tests a key without logging the answer |

      Each deploy copies them to a new folder in `/etc/preflop/sets` on the server (root only). The server keeps those of the running and of the previous release, and removes the others. Values may not contain a single quote or a line break, or end in a backslash. A release that does not become ready is replaced by the previous one with its previous secrets. Without the two `VPS_` secrets the deploy workflow does nothing.
3. **Vercel**
   1. The three projects are linked to `DansiDanutz/PreFlop` (root directories `apps/web`, `apps/console` and `apps/table`).
   2. Each needs `VITE_API_URL=https://srv2200536.hstgr.cloud`; the console also needs `VITE_WEB_URL=https://preflop-staging-web.vercel.app`.
   3. If Vercel asks for access to the repository, approve the Vercel GitHub app for it.

## Deploying
- **Mobile apps.** The iOS and Android apps (`apps/mobile`) talk to the staging API from the origins `capacitor://localhost` and `https://localhost`, which `CORS_ORIGINS` allows. CI builds an installable Android APK (`.github/workflows/mobile.yml`).
- **Automatic.** Every push to `main` runs CI. When CI passes, **Deploy staging** (`.github/workflows/deploy-staging.yml`) builds the two images on the runner, sends them and the secrets to the server over SSH in one request (a second deploy waits until it ends), starts the API, then the simulator, checks `/v1/health/ready`, and runs the end-to-end smoke test below against the live environment. It runs only for pushes to this repository, never for a pull request. Vercel builds the three sites from the same push, and builds a preview for every pull request. Previews talk to the staging API from their unique deployment URL (`<project>-<hash>-irises-projects-ce549f63.vercel.app`, listed under the project's Deployments); the API's `CORS_ORIGINS` allows that pattern, but not the branch aliases (`…-git-<branch>-…`).
- **By hand.** Use Actions → Deploy staging → Run workflow. For the running or the previous commit it applies the secrets and keeps the images already on the server.
- **Order.** Migrations are forward-only and run when the API starts, so the API always deploys before the simulator.
- **Interruptions.** If GitHub's connection drops while the secrets and images are being sent, nothing is started: run the deploy again. Once the server starts the release, it carries on without the connection; `/var/lib/preflop/up.log` there has what Compose said. If the server itself goes down in that moment, run the deploy again; `deploy.sh status` says so when the containers are of another commit than the one on record. The new API container replaces the old one, so the API is away for some seconds on each deploy; the old process gets 30 s (`stop_grace_period`) to finish the worker tick in flight. A release that is not ready within 3 minutes is replaced by the previous one and the run fails. That covers starting up only: when the smoke test after it fails, the run fails but the new release and its secrets stay, so roll back by hand (*Operating*). Migrations are not undone, so each must work with the previous release too.
- **Rehearsal.** CI's `docker` job installs both images with `deploy/vps/deploy.sh` next to a throwaway database and runs the smoke test, on every pull request.

## Operating
| Task | Command |
|---|---|
| Health | `curl https://srv2200536.hstgr.cloud/v1/health/ready` |
| Release and containers | `/opt/preflop/deploy.sh status` on the server |
| Logs | `docker logs --tail 200 preflop-api-1` · `docker logs --tail 200 preflop-sim-1`, on the server. No workflow prints them: this repository's Actions logs are public |
| Rollback | `/opt/preflop/deploy.sh rollback` on the server: the previous release with the secrets it ran with (both are kept; older ones are removed). If it ran without an `MFA_ENCRYPTION_KEY` and there is one now, it gets that key. Use `/opt/preflop/deploy.sh "deploy <previous commit>"` instead to keep the secrets now in use, for example after a password was replaced. The next **Deploy staging** uses the GitHub repository secrets again, so correct a wrong value there, but never remove or change `MFA_ENCRYPTION_KEY`. **To undo a change of secrets alone** (the same commit deployed again), `rollback` does not help: it goes to the previous commit, and the replaced values are gone from the server. Keep the old values in the password manager when you change one, set them again in GitHub and run **Deploy staging** on the same commit |
| Connections | The database role allows 40; the API uses up to `DB_POOL_MAX` (12 in `compose.yml`) and the simulator 4 |
| Database backup and restore | Supabase's daily project backups, plus our own daily dump and restore drill; see *Backups and restore drill* below. Before a risky migration: `scripts/db-backup.sh dump "$DATABASE_URL" before.dump` |
| Metrics | `GET /v1/admin/metrics` (admin token) |
| Rotate the simulator's table keys | `/opt/preflop/deploy.sh "deploy <running commit>"` after `docker rm -f preflop-sim-1` (a new container re-seeds and rotates its keys) |

## Smoke test and uptime

**End-to-end smoke test** (`scripts/staging-smoke.mjs`, Node 22, no dependencies). It runs as the last step of every staging deploy and fails the deploy run when the live environment does not work as a player would use it:

1. the API is ready (database and worker heartbeat);
2. the lobby lists a simulated play-money table that is ready and has an open round;
3. a fresh player registers (`smoke-<time>@preflop-smoke.test`) and holds the play starting balance;
4. the WebSocket stream authenticates the player and delivers events for that table;
5. a play bet is accepted on the open round, settles within the budget (3 minutes per wait), and the wallet moves by exactly stake and payout;
6. the website, console and club tablet serve the app, and in the deploy workflow the build of the commit just deployed: every site carries `<meta name="build-commit">` (`deploy/build-commit.mjs`, from Vercel's `VERCEL_GIT_COMMIT_SHA`), and the test waits until it is the deployed commit (`EXPECTED_COMMIT`) or a later commit on main (`ACCEPT_NEWER_ON=origin/main`, asked of git on every poll), since Vercel builds the sites separately from the server deploy and a newer push may already be live. A site that still serves an older build passes too when nothing it builds changed since (a path rule), or when Vercel itself reported the site "Skipped - Not affected" on every mainline commit since that build (`deploy/vercel-skips.mjs`, read from the commit statuses with the workflow's `GITHUB_TOKEN`): Vercel reads the lockfile per project, so a dependency change in a package one site does not use leaves that site unbuilt. A manual deploy of another ref checks the sites for being up only; a git failure never passes a site. Neither does a GitHub failure.

Run it by hand against staging with `node scripts/staging-smoke.mjs`, or against another environment with `API_URL=… SITE_URLS=a,b,c node scripts/staging-smoke.mjs` (`SITE_URLS=` empty skips the sites). Each run leaves one smoke player account behind.

**Uptime** (`.github/workflows/uptime.yml`). Every 15 minutes a probe fetches `/v1/health/ready`, the lobby (`/v1/lobby` must list a ready play table with an open round, the smoke test's step 2: the only outside sign that the simulator is alive, since it has no public service) and the three sites, retrying three times ten seconds apart. When something is down the run fails (GitHub emails the repository owner about failed scheduled runs) and the workflow opens one issue titled "Staging is down" with the label `uptime`, or adds the new probe to the open one; it recognises its own issue by a marker in the body, so other issues with that label are untouched. The next healthy probe closes the issue. Run it on demand from the Actions tab.

## Backups and restore drill

Two layers, so losing the database is a bad hour and not a bad month:

1. **Supabase** keeps daily backups of the whole project (Pro plan), restorable from its dashboard. They are the first line, and they belong to the project, not to this repository.
2. **Our own daily dump** (`.github/workflows/backup.yml`, every day at 03:23 UTC and on demand). The run takes a `pg_dump` of the staging database (custom format, compressed), **restores it into a scratch PostgreSQL 17 on the runner**, verifies the copy, encrypts the dump and keeps it as a workflow artifact for 30 days (Actions → the run → Artifacts). A backup nobody has restored is a hope, so every weekly run is also the restore drill; a failing run means the backup or the restore is broken, and GitHub emails the owner about failed scheduled runs.

The verification checks that the restored copy has the same applied migrations and the same row count in every table as the source **as of the dump's snapshot** (the drill reads those in the transaction whose snapshot `pg_dump` uses, so a bet placed while the dump runs never fails a good restore), that the ledger sums to zero in every currency, and that every audit event's hash recomputes from its predecessor and its text, the chain is unbroken and `audit_head` is its last event. Any difference fails the run.

The workflow reads two repository secrets: `DATABASE_URL` (the same connection string the services use, with `sslmode=verify-full`; the Supabase CA in `deploy/supabase-ca.crt` verifies the server; one secret serves both) and `BACKUP_PASSPHRASE` (at least 32 random characters, e.g. `openssl rand -base64 48`). The artifact is the dump encrypted with that passphrase (`openssl enc -aes-256-cbc -pbkdf2 -iter 600000`): a dump holds accounts, password hashes and 2FA secrets, and anyone who can read the repository can download its artifacts. Keep the passphrase where the team keeps secrets, outside GitHub too; without it the artifacts are noise. Without either secret the run fails saying which one is missing. To use an artifact:

```sh
BACKUP_PASSPHRASE='…' openssl enc -d -aes-256-cbc -pbkdf2 -iter 600000 -in preflop-staging-<time>.dump.enc -out staging.dump -pass env:BACKUP_PASSPHRASE
```

By hand, from a machine with PostgreSQL client tools of version 17 or newer (the dump must come from a `pg_dump` at least as new as the server):

```sh
scripts/db-backup.sh dump    "$DATABASE_URL" staging.dump               # back up
scripts/db-backup.sh drill   "$DATABASE_URL" postgres://localhost/preflop_drill   # dump, restore into a scratch db, verify
scripts/db-backup.sh restore "$TARGET_URL"   staging.dump               # restore into a fresh, empty database
scripts/db-backup.sh verify  "$DATABASE_URL" "$TARGET_URL"             # compare a restored copy with its source
```

The script never prints connection strings. `restore` refuses a target that already holds tables. `drill` drops and recreates its scratch database, and only one that does not exist yet or that an earlier drill created (it marks its scratch databases with a database comment): a scratch URL that reaches a real database by another host name or role is refused, so the drill can never drop what it protects. To restore staging itself after a loss: create an empty database (Supabase SQL editor, or `create database`), `restore` into it, point the `DATABASE_URL` repository secret at it, and deploy; the API applies any newer migrations at start.

## First demo data
See `deploy/staging-bootstrap.md` for the API calls that create a free-chip tournament and a leaderboard after the first deploy.

## Cost (approximate, staging)
- **Server:** no extra cost while it shares a server that is already paid for (up to 1 GB of memory).
- **Supabase:** no extra cost: the staging database lives inside a project the organization already pays for.
- **Vercel:** Hobby or Pro, depending on the team plan.
