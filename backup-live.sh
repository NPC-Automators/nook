#!/usr/bin/env bash
# Automated Nook backup: DB (sqlite online backup) + uploads tar.
# Retention: keep last 14 daily sets. Never touches .live-env.
# Scan 2026-12-18 (Ops): flock against overlapping runs, private
# permissions (umask 077 + chmod 600 — backups contain the full
# DB), sha256 checksum per file.
set -euo pipefail
umask 077
RUNTIME="$HOME/workspace/nook-live-runtime"
DEST="$RUNTIME/backups/auto"
mkdir -p "$DEST"
chmod 700 "$DEST" 2>/dev/null || true
exec 9>"$DEST/.backup.lock"
if ! flock -n 9; then
  echo "backup already running; skipping" >&2
  exit 0
fi
TS="$(date +%Y%m%d-%H%M%S)"
sqlite3 "$RUNTIME/db/nook.db" ".backup '$DEST/nook-db-$TS.db'"
OK="$(sqlite3 "file:$DEST/nook-db-$TS.db?mode=ro" 'PRAGMA integrity_check;')"
if [ "$OK" != "ok" ]; then echo "BACKUP INTEGRITY FAIL $TS: $OK" >&2; exit 1; fi
chmod 600 "$DEST/nook-db-$TS.db"
(cd "$DEST" && sha256sum "nook-db-$TS.db" > "nook-db-$TS.db.sha256")
chmod 600 "$DEST/nook-db-$TS.db.sha256"
if [ -d "$RUNTIME/uploads" ]; then
  tar -czf "$DEST/nook-uploads-$TS.tar.gz" -C "$RUNTIME" uploads
  chmod 600 "$DEST/nook-uploads-$TS.tar.gz"
  (cd "$DEST" && sha256sum "nook-uploads-$TS.tar.gz" > "nook-uploads-$TS.tar.gz.sha256")
  chmod 600 "$DEST/nook-uploads-$TS.tar.gz.sha256"
fi
ls -1t "$DEST"/nook-db-*.db 2>/dev/null | tail -n +15 | xargs -r rm -f
ls -1t "$DEST"/nook-db-*.db.sha256 2>/dev/null | tail -n +15 | xargs -r rm -f
ls -1t "$DEST"/nook-uploads-*.tar.gz 2>/dev/null | tail -n +15 | xargs -r rm -f
ls -1t "$DEST"/nook-uploads-*.tar.gz.sha256 2>/dev/null | tail -n +15 | xargs -r rm -f
echo "backup ok $TS integrity=$OK"
