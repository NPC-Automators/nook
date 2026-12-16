# Nook database backup and restore runbook

Status: written 2026-12-16 from code inspection. The backup mechanism
in code is real, but the live schedule, off-server copy, retention and
restore test are **unverified** until Mahin confirms the items in
section 9. Do not treat this document as proof that live backups exist.

## 1. What the database actually is (from the code)

- One SQLite file. `DATABASE_URL` env var, default `sqlite://nook.db`
  relative to the backend working directory
  (`backend/src/config.rs`, `backend/README.md`).
- WAL journal mode, 5 second busy timeout, pool of 5 connections
  (`backend/src/db.rs`). WAL means recent committed rows may live in
  the `nook.db-wal` sidecar file, not yet in `nook.db` itself.
- 45 migration files in `backend/migrations/` (001 to 048, some
  numbers skipped). Migrations are embedded and run automatically on
  every backend start (`connect_and_migrate`). Applied migrations are
  recorded in the `_sqlx_migrations` table inside the DB.
- Uploaded files are **not** in the database: product images under
  `backend/uploads/`, KYC documents under `backend/uploads/kyc/`
  (`backend/src/uploads.rs`). A DB-only backup restores orders and
  accounts but loses images and KYC files. Both must be backed up.
- Secrets/config (`.live-env`, `JWT_SECRET`, `TRUST_PROXY`, tunnel
  config) are not in the DB either. They need their own secure copy,
  stored separately from DB backups. Never commit any of this to git.

## 2. What already exists in code

Admin-only endpoints (`backend/src/routes/admin.rs`, section 21):

- `GET /api/v1/admin/backup/status` — DB size, WAL size, list of
  existing backups.
- `POST /api/v1/admin/backup` — creates a consistent snapshot with
  SQLite `VACUUM INTO` in a `backups/` directory **next to the DB
  file**, named `nook-backup-YYYYMMDD-HHMMSS-xxxxxxxx.db`
  (UTC stamp + 8 hex chars). Writes an audit-log entry.
- `GET /api/v1/admin/backup/download/:name` — download one backup;
  name is strictly validated (no path traversal).

`VACUUM INTO` is the correct snapshot method here: it is consistent
while the server is running and includes WAL contents. A plain
`cp nook.db` is **not** a valid backup while WAL is in use, and
deleting `nook.db-wal` by hand can lose committed orders.

## 3. What does not exist yet (the gaps)

Nothing in the repo provides:

1. A schedule. Backups happen only when an admin clicks/POSTs.
2. An off-server copy. `backups/` sits on the same disk as the DB, so
   disk failure, server loss or accidental deletion takes both.
3. Retention/pruning. Backups accumulate forever until the disk fills.
4. A restore procedure or endpoint. Restore is a manual file swap
   (section 7).
5. Encryption or access rules for backup files. A backup contains
   password hashes, emails, addresses, order history and KYC
   references. Treat it like the live DB: file permissions `600`,
   never send it through Messenger/WhatsApp/email, never commit it.
6. Backup of `backend/uploads/` (incl. `uploads/kyc/`).
7. Any failure alert. A silently failing backup job looks identical
   to a working one until the day it is needed.

## 4. Daily backup procedure (to set up on the live server)

Recommended: a server-side cron job using the `sqlite3` CLI in
read-only mode. This avoids storing an admin token in cron. The admin
endpoint in section 2 remains the manual "backup right now" button,
for example before a deploy.

Example (paths are placeholders until Mahin confirms section 9):

```sh
#!/bin/sh
# /usr/local/bin/nook-backup.sh  (run from cron, e.g. daily 03:30 Asia/Dhaka)
set -eu
DB=/path/to/backend/nook.db
DIR="$(dirname "$DB")/backups"
mkdir -p "$DIR"
STAMP="$(date -u +%Y%m%d-%H%M%S)"
OUT="$DIR/nook-backup-$STAMP-$(head -c4 /dev/urandom | od -An -tx1 | tr -d ' \n').db"
sqlite3 "file:$DB?mode=ro" "VACUUM INTO '$OUT';"
# A backup that does not pass integrity_check is not a backup.
[ "$(sqlite3 -readonly "$OUT" 'PRAGMA integrity_check;')" = "ok" ] \
  || { echo "BACKUP FAILED integrity_check: $OUT" >&2; exit 1; }
chmod 600 "$OUT"
sha256sum "$OUT" > "$OUT.sha256"
# Uploads (product images + KYC) on the same schedule:
tar -czf "$DIR/nook-uploads-$STAMP.tar.gz" -C "$(dirname "$DB")" uploads
chmod 600 "$DIR/nook-uploads-$STAMP.tar.gz"
echo "backup ok: $OUT"
```

Rules around it:

- Run daily at a low-traffic time; also run manually **before every
  deploy** (including the pending v163-v166 deploy) and before any
  migration-heavy change. Pre-deploy backup is the rollback point.
- Cron must surface failure: non-zero exit, log file checked, and an
  alert (even a simple message to Mahin) if the job fails or if the
  newest backup is older than 26 hours. "No alert" must never be the
  only signal.
- Check free disk space in the job; stop and alert rather than fill
  the disk the live DB needs.

## 5. Off-server copy

- Copy each day's DB backup + checksum + uploads archive off the
  server the same day (rsync/rclone/scp to a second machine or object
  storage; provider is Mahin's/CEO's choice, none is set up in code).
- The off-server copy is the one that matters in a server-loss event.
  Same-disk `backups/` only protects against bad deploys and
  accidental row deletion.
- Encrypt before or during transfer (the transfer channel and the
  storage must both be private; KYC files are in the uploads archive).
- Verify the copy landed: compare the `.sha256` after transfer, at
  least weekly, automatically if possible.

## 6. Retention (proposed, needs Mahin/CEO confirmation)

- 7 daily, 4 weekly, 3 monthly DB backups, on-server and off-server.
- Prune only files matching `nook-backup-*.db` / `nook-uploads-*.tar.gz`
  older than the retention window; never prune the newest backup,
  and never prune when the latest backup job failed.
- Keep pre-deploy backups until that deploy is confirmed good live.

## 7. Restore procedure (manual, in order)

Restore is downtime work. Do it in this order; do not skip step 2.

1. **Pick the backup.** Newest backup that predates the problem.
   Note its timestamp: everything after it (orders, signups,
   commissions) will be lost. That data-loss window is the RPO;
   with daily backups it is up to 24 hours. Say this out loud to
   CEO/Mahin before proceeding.
2. **Verify it before touching live.** Run the test script against
   the chosen backup file (it only reads the file and works in a
   temp dir):
   `scripts/backup-restore-test.sh /path/to/nook-backup-....db`
   It must print `PASS`. Also check the `.sha256` if present.
3. **Stop writes.** Stop the backend (and anything that restarts it,
   e.g. the watchdog) so nothing writes during the swap. Confirm how
   the live backend is started/stopped with Mahin first (section 9).
4. **Preserve the current state.** Rename the current `nook.db`,
   `nook.db-wal`, `nook.db-shm` to `nook.db.broken-YYYYMMDD-HHMMSS`
   (keep all three together). Never delete them during the incident;
   they are the only copy of post-backup data and may allow manual
   recovery later.
5. **Swap in the backup.** Copy the verified backup to the live DB
   path as `nook.db`. Make sure no stale `nook.db-wal`/`nook.db-shm`
   from the old DB remains next to it. Set owner/permissions to match
   what the backend runs as (`600` or as before).
6. **Restore uploads** from the matching `nook-uploads-*.tar.gz` if
   files were lost too. DB and uploads from the same date belong
   together.
7. **Start the backend.** Migrations run automatically on start.
   Warning: restoring an older backup under newer code migrates it
   forward (normally fine, that is the deploy path). Restoring a
   newer backup under older code is not supported; match code and
   backup era, or deploy current code first.
8. **Verify live.** `GET /health`, admin backup status, log in,
   check latest order/affiliate counts against expectations, place
   no test orders on live data unless CEO/Mahin approve. Confirm the
   frontend (server.mjs) is serving and the tunnel is up.
9. **Resume backups.** Run one manual backup immediately after a
   successful restore, and record the incident: backup used, data
   lost window, who did it, date.

If step 8 fails: stop the backend, put the preserved
`nook.db.broken-*` files back exactly as they were, restart, and
escalate to Mahin instead of improvising.

## 8. Restore test (monthly)

A backup that has never been restored is a hope, not a backup.

- Monthly, and after any change to the backup job: download/copy the
  newest off-server backup to a non-live machine and run
  `scripts/backup-restore-test.sh <that file>`.
- The script snapshots the file read-only into a temp dir, runs
  `integrity_check` and `foreign_key_check`, restores into a second
  temp dir, and verifies every table and row count matches. It never
  modifies its input.
- Record date, backup filename, PASS/FAIL and row/table counts in
  this file's log below (or wherever Mahin tracks ops).
- A fuller test (start the backend against the restored copy on a
  spare port and log in) is better still, but only on a non-live
  machine, never against the live DB path.

### Restore test log

| Date | Backup file | Result | Tables/rows | Tested by |
|------|-------------|--------|-------------|-----------|
| 2026-12-16 | synthetic test DB (not live) | PASS | 4 tables / 9 rows | Muse (script self-test) |

## 9. What Mahin must confirm about live (open questions)

Until these are answered, live backup status is unknown:

1. Live DB absolute path and the actual `DATABASE_URL` value in
   `.live-env` (path only; no secrets needed for this).
2. Backend working directory and how it is started/stopped/restarted
   (watchdog name, command), for restore step 3.
3. Does any scheduled backup exist today? Frequency, time, mechanism
   (cron/admin endpoint/manual)?
4. Where do backups live, and is there an off-server copy? Where,
   how transferred, encrypted or not?
5. Retention: how many backups are kept, who prunes them?
6. Date and result of the last restore test, if any.
7. Live `uploads/` location and size, and whether it is backed up.
8. Who has access to the server and to backup files?
9. Free disk space on the live server, and DB + WAL current size
   (admin backup status shows both).
10. Agreed RPO: is losing up to 24 hours of orders acceptable, or is
    more frequent backup (e.g. every 6 hours) needed before launch?

## 10. Quick reference

- Manual backup now: admin panel / `POST /api/v1/admin/backup`.
- Check backups: `GET /api/v1/admin/backup/status`.
- Test a backup file: `scripts/backup-restore-test.sh <file>`.
- Never: `cp` the live `nook.db` alone as a "backup"; delete
  `nook.db-wal` by hand; commit or message a backup file; restore
  over live without preserving the current DB first.
