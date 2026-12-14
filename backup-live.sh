#!/usr/bin/env bash
# Automated Nook backup: DB (sqlite online backup) + uploads tar.
# Retention: keep last 14 daily sets. Never touches .live-env.
set -euo pipefail
RUNTIME="$HOME/workspace/nook-live-runtime"
DEST="$RUNTIME/backups/auto"
mkdir -p "$DEST"
TS="$(date +%Y%m%d-%H%M%S)"
sqlite3 "$RUNTIME/db/nook.db" ".backup '$DEST/nook-db-$TS.db'"
# Verify copy integrity before keeping it
OK="$(sqlite3 "file:$DEST/nook-db-$TS.db?mode=ro" 'PRAGMA integrity_check;')"
if [ "$OK" != "ok" ]; then echo "BACKUP INTEGRITY FAIL $TS: $OK" >&2; exit 1; fi
if [ -d "$RUNTIME/uploads" ]; then
  tar -czf "$DEST/nook-uploads-$TS.tar.gz" -C "$RUNTIME" uploads
fi
# Retention
ls -1t "$DEST"/nook-db-*.db 2>/dev/null | tail -n +15 | xargs -r rm -f
ls -1t "$DEST"/nook-uploads-*.tar.gz 2>/dev/null | tail -n +15 | xargs -r rm -f
echo "backup ok $TS integrity=$OK"
