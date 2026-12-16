#!/usr/bin/env bash
# backup-restore-test.sh — prove a Nook SQLite backup can be restored.
#
# What it does (and only this):
#   1. Opens the source DB READ-ONLY (SQLite URI mode=ro). It never
#      writes to, checkpoints, vacuums in place, or deletes the source,
#      so it is safe to point at a copy of the live DB — and it is also
#      safe, though not necessary, to point at the live file itself.
#   2. Takes a consistent snapshot with VACUUM INTO into a fresh temp
#      directory (this includes anything still sitting in the -wal
#      sidecar; a plain `cp nook.db` would silently miss those rows).
#   3. Runs PRAGMA integrity_check + foreign_key_check on the snapshot.
#   4. "Restores" the snapshot into a second temp directory (the same
#      file-copy a real restore performs), re-runs integrity_check,
#      and verifies every table exists with the exact same row count
#      as the snapshot.
#   5. Deletes the temp directory (unless --keep) and prints PASS/FAIL.
#
# Usage:
#   scripts/backup-restore-test.sh [path-to-db] [--keep]
#   scripts/backup-restore-test.sh --help
#
# Default DB: backend/nook.db (relative to the repo root, i.e. the
# parent of this script's directory; falls back to ./backend/nook.db).
# Point it at a backup file to test that backup, e.g.
#   scripts/backup-restore-test.sh backend/backups/nook-backup-....db
#
# Exit codes: 0 = PASS, 1 = FAIL (corrupt / mismatch), 2 = usage/setup.
# Requires: sqlite3 CLI, or python3 with the stdlib sqlite3 module
# (automatic fallback, same checks).

set -euo pipefail

KEEP=0
SRC=""
for arg in "$@"; do
  case "$arg" in
    --keep) KEEP=1 ;;
    -h|--help)
      sed -n '2,33p' "$0" | sed 's/^# \{0,1\}//'
      exit 0 ;;
    -*) echo "FAIL: unknown option: $arg (try --help)" >&2; exit 2 ;;
    *)
      if [ -n "$SRC" ]; then
        echo "FAIL: only one database path may be given" >&2; exit 2
      fi
      SRC="$arg" ;;
  esac
done

if [ -z "$SRC" ]; then
  SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
  if [ -f "$SCRIPT_DIR/../backend/nook.db" ]; then
    SRC="$SCRIPT_DIR/../backend/nook.db"
  else
    SRC="backend/nook.db"
  fi
fi

fail() { echo "FAIL: $1" >&2; exit "${2:-1}"; }

[ -f "$SRC" ] || fail "source database not found: $SRC
       Pass a path explicitly, e.g. scripts/backup-restore-test.sh backend/backups/nook-backup-YYYYMMDD-HHMMSS-xxxxxxxx.db" 2
[ -s "$SRC" ] || fail "source database is empty (0 bytes): $SRC" 2

# Refuse anything that is not a SQLite 3 file, so a typo'd path to a
# log/config file fails loudly instead of producing a confusing error.
HEADER="$(head -c 15 "$SRC" 2>/dev/null || true)"
[ "$HEADER" = "SQLite format 3" ] || fail "not a SQLite 3 database file: $SRC" 2

SRC_ABS="$(cd "$(dirname "$SRC")" && pwd)/$(basename "$SRC")"

WORK="$(mktemp -d "${TMPDIR:-/tmp}/nook-backup-restore-test.XXXXXX")"
cleanup() {
  if [ "$KEEP" -eq 1 ]; then
    echo "Kept temp dir (--keep): $WORK"
  else
    rm -rf "$WORK"
  fi
}
trap cleanup EXIT

BACKUP="$WORK/backup/nook-backup.db"
RESTORED_DIR="$WORK/restored"
RESTORED="$RESTORED_DIR/nook.db"
mkdir -p "$WORK/backup" "$RESTORED_DIR"

echo "Nook backup/restore test"
echo "  source (read-only, never modified): $SRC_ABS"
echo "  temp work dir:                      $WORK"
echo

# ---------------------------------------------------------------------------
# Python fallback: identical checks, used only when sqlite3 CLI is absent.
# ---------------------------------------------------------------------------
run_python() {
  SRC_ABS="$SRC_ABS" BACKUP="$BACKUP" RESTORED="$RESTORED" python3 - <<'PYEOF'
import os, shutil, sqlite3, sys
from urllib.parse import quote

src, backup, restored = os.environ["SRC_ABS"], os.environ["BACKUP"], os.environ["RESTORED"]

def ro_connect(path):
    return sqlite3.connect(f"file:{quote(path)}?mode=ro", uri=True)

def check(path, label):
    con = ro_connect(path)
    try:
        rows = [r[0] for r in con.execute("PRAGMA integrity_check")]
        if rows != ["ok"]:
            print(f"FAIL: integrity_check on {label}: {rows[:5]}")
            sys.exit(1)
        print(f"  integrity_check ({label}): ok")
        fk = con.execute("PRAGMA foreign_key_check").fetchall()
        if fk:
            print(f"  WARNING: foreign_key_check ({label}): {len(fk)} violation(s), first: {fk[0]}")
        else:
            print(f"  foreign_key_check ({label}): ok")
        tables = [r[0] for r in con.execute(
            "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")]
        counts = {}
        for t in tables:
            counts[t] = con.execute(
                'SELECT COUNT(*) FROM "%s"' % t.replace('"', '""')).fetchone()[0]
        return counts
    finally:
        con.close()

print("[1/4] Snapshot source -> temp backup (VACUUM INTO, source read-only)")
con = ro_connect(src)
try:
    con.execute("VACUUM INTO ?", (backup,))
finally:
    con.close()
print(f"  snapshot written: {os.path.getsize(backup)} bytes")

print("[2/4] Verify snapshot")
snap_counts = check(backup, "snapshot")

print("[3/4] Restore snapshot into a fresh temp directory")
shutil.copyfile(backup, restored)
print(f"  restored to: {restored}")

print("[4/4] Verify restored database (tables + row counts vs snapshot)")
rest_counts = check(restored, "restored")
if snap_counts != rest_counts:
    for t in sorted(set(snap_counts) | set(rest_counts)):
        if snap_counts.get(t) != rest_counts.get(t):
            print(f"FAIL: table {t}: snapshot={snap_counts.get(t)} restored={rest_counts.get(t)}")
    sys.exit(1)
for t in sorted(rest_counts):
    print(f"  {t}: {rest_counts[t]} rows")
mig = rest_counts.get("_sqlx_migrations")
if mig is not None:
    print(f"  migrations applied (_sqlx_migrations): {mig}")
print()
print(f"PASS: backup/restore verified — {len(rest_counts)} tables, "
      f"{sum(rest_counts.values())} rows, integrity ok. Source untouched.")
PYEOF
}

if ! command -v sqlite3 >/dev/null 2>&1; then
  if command -v python3 >/dev/null 2>&1; then
    echo "sqlite3 CLI not found; using python3 sqlite3 fallback."
    echo
    run_python
    exit 0
  fi
  fail "neither sqlite3 CLI nor python3 is available" 2
fi

# ---------------------------------------------------------------------------
# sqlite3 CLI path.
# Read-only URI for the source. Percent-encode the characters that would
# otherwise be parsed as URI syntax in the path.
# ---------------------------------------------------------------------------
uri_escape() {
  local p="$1"
  p="${p//%/%25}"
  p="${p//\?/%3F}"
  p="${p//#/%23}"
  printf '%s' "$p"
}
SRC_URI="file:$(uri_escape "$SRC_ABS")?mode=ro"
sql_escape() { printf '%s' "${1//\'/\'\'}"; }

integrity_ok() { # $1 = db path or uri, $2 = label
  local out
  out="$(sqlite3 -readonly -batch -noheader -list "$1" "PRAGMA integrity_check;")" \
    || fail "integrity_check could not run on $2"
  if [ "$out" != "ok" ]; then
    echo "$out" | head -n 20 >&2
    fail "integrity_check FAILED on $2 (see above)"
  fi
  echo "  integrity_check ($2): ok"
  local fk
  fk="$(sqlite3 -readonly -batch -noheader -list "$1" "PRAGMA foreign_key_check;")"
  if [ -n "$fk" ]; then
    echo "  WARNING: foreign_key_check ($2) reported violations:"
    echo "$fk" | head -n 10 | sed 's/^/    /'
  else
    echo "  foreign_key_check ($2): ok"
  fi
}

table_counts() { # $1 = db path or uri -> "table<TAB>count" lines, sorted
  local tables t esc
  tables="$(sqlite3 -readonly -batch -noheader -list "$1" \
    "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name;")"
  [ -n "$tables" ] || fail "no tables found in $1 — is this really the Nook database?"
  while IFS= read -r t; do
    [ -n "$t" ] || continue
    esc="${t//\"/\"\"}"
    printf '%s\t%s\n' "$t" \
      "$(sqlite3 -readonly -batch -noheader -list "$1" "SELECT COUNT(*) FROM \"$esc\";")"
  done <<EOF
$tables
EOF
}

echo "[1/4] Snapshot source -> temp backup (VACUUM INTO, source read-only)"
# VACUUM INTO target must not already exist; $BACKUP is in a fresh temp dir.
sqlite3 -readonly -batch "$SRC_URI" "VACUUM INTO '$(sql_escape "$BACKUP")';" \
  || fail "VACUUM INTO snapshot failed"
echo "  snapshot written: $(wc -c < "$BACKUP" | tr -d ' ') bytes"
if command -v sha256sum >/dev/null 2>&1; then
  echo "  snapshot sha256:  $(sha256sum "$BACKUP" | awk '{print $1}')"
fi

echo "[2/4] Verify snapshot"
integrity_ok "$BACKUP" "snapshot"
table_counts "$BACKUP" > "$WORK/snapshot-counts.tsv"

echo "[3/4] Restore snapshot into a fresh temp directory"
cp "$BACKUP" "$RESTORED"
echo "  restored to: $RESTORED"

echo "[4/4] Verify restored database (tables + row counts vs snapshot)"
integrity_ok "$RESTORED" "restored"
table_counts "$RESTORED" > "$WORK/restored-counts.tsv"

if ! diff -u "$WORK/snapshot-counts.tsv" "$WORK/restored-counts.tsv" > "$WORK/counts.diff"; then
  cat "$WORK/counts.diff" >&2
  fail "table/row-count mismatch between snapshot and restored database"
fi

sed 's/\t/: /; s/$/ rows/' "$WORK/restored-counts.tsv" | sed 's/^/  /'
MIGRATIONS="$(awk -F '\t' '$1 == "_sqlx_migrations" { print $2 }' "$WORK/restored-counts.tsv")"
[ -n "$MIGRATIONS" ] && echo "  migrations applied (_sqlx_migrations): $MIGRATIONS"

TABLES="$(wc -l < "$WORK/restored-counts.tsv" | tr -d ' ')"
ROWS="$(awk -F '\t' '{ s += $2 } END { print s + 0 }' "$WORK/restored-counts.tsv")"
echo
echo "PASS: backup/restore verified — $TABLES tables, $ROWS rows, integrity ok. Source untouched."
