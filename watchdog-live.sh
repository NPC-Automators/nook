#!/usr/bin/env bash
# nook-live-watchdog — keep the live Nook stack up.
# Backend :3001 (Rust, JWT_SECRET from .live-env), frontend :3000 (node,
# proxies /api to :3001), Cloudflare named tunnel nook.npcautomators.com
# -> :3000 (permanent URL, recorded in .live-url). Pinggy retired
# 2026-12-09 by Mahin's order. Run by Muse cron `nook-live-watchdog`
# every 2 minutes. Silent when healthy; logs restarts to .live-watchdog.log.
set -u
NOOK="$HOME/workspace/nook"
LOG="$NOOK/.live-watchdog.log"
URL_FILE="$NOOK/.live-url"
TUNNEL_LOG="$NOOK/.live-tunnel.log"
PROXY="http://hatch-egress-proxy:3128"
export PATH="$HOME/.cargo/bin:/usr/local/bin:/usr/bin:/bin"

log() { echo "$(date -Is) $*" >> "$LOG"; }

# Health-check hardening (2026-11-30, backend-flapping investigation):
# a single 5s curl can time out under load (cargo tests, load 5-10 on 1.5
# shared CPUs) while the backend is healthy, and the old code then pkill'd
# a healthy backend — most of the "crashes" were this false positive plus
# intentional deploy kills. Now: 3 attempts x 10s before declaring down.
# flock prevents two watchdog runs (cron + a worker's manual run) from
# racing each other into double starts (EADDRINUSE) or double kills.
# NOTE: children are spawned with 9>&- — without it the backend inherits
# fd 9 and holds the lock for its whole lifetime, neutering every later
# watchdog run (found 2026-11-30: backend PID 12283 held the lock).
exec 9>"$NOOK/.live-watchdog.lock"
if ! flock -n 9; then exit 0; fi

health_ok() { # $1 = url
  local i
  for i in 1 2 3; do
    if curl -sf --max-time 10 "$1" >/dev/null 2>&1; then return 0; fi
    sleep 2
  done
  return 1
}

# --- backend :3001 ---
# P1 #16 (2026-12-16 scan): migration livelock. Migrations run at
# backend startup before /health answers; a migration slower than the
# health window (~36s) used to get pkill'd mid-transaction, roll back,
# restart, and loop forever. The backend now writes a <db>.migrating
# marker (pid + started_epoch) before migrating and removes it after
# (see pre_migration_guard in backend/src/main.rs). While a fresh
# (<30 min) marker with a live pid exists, NEVER kill/restart the
# backend. A stale marker (dead pid / >30 min = wedged) is removed so
# normal restart resumes. Repeated failed restarts (e.g. a failing
# migration) back off exponentially instead of tight-looping every
# cron tick: first 2 failures restart immediately as before, then
# 2m, 4m, 8m, 16m, capped 30m. A healthy check clears the streak.
BACKEND_FAIL_STATE="$NOOK/.live-watchdog-backend-failures"

migrating_marker() { # echoes marker path if a migration is in progress
  local candidates=() db_url db_path marker pid started now age
  if [ -f "$NOOK/.live-env" ]; then
    db_url=$(sed -n 's/^\(export \)\{0,1\}DATABASE_URL=//p' "$NOOK/.live-env" | tail -1 | tr -d "\"' ")
    db_path=${db_url#sqlite://}; db_path=${db_path#sqlite:}; db_path=${db_path%%\?*}
    case "$db_path" in
      /*) candidates+=("$db_path.migrating") ;;
      ?*) candidates+=("$NOOK/backend/$db_path.migrating") ;;
    esac
  fi
  candidates+=("$HOME/workspace/nook-live-runtime/db/nook.db.migrating" "$NOOK/backend/nook.db.migrating")
  now=$(date +%s)
  for marker in "${candidates[@]}"; do
    [ -f "$marker" ] || continue
    pid=$(sed -n 's/^pid=//p' "$marker" | head -1)
    started=$(sed -n 's/^started_epoch=//p' "$marker" | head -1)
    case "$started" in ''|*[!0-9]*) started=0 ;; esac
    age=$((now - started))
    if [ "$age" -lt 1800 ] && { [ -z "$pid" ] || kill -0 "$pid" 2>/dev/null; }; then
      echo "$marker"
      return 0
    fi
    log "backend: removing stale migrating marker $marker (pid=${pid:-?} age=${age}s)"
    rm -f "$marker"
  done
  return 1
}

backend_backoff_remaining() { # echoes seconds to wait before restarting (0 = now)
  local count last now exp wait remain
  [ -f "$BACKEND_FAIL_STATE" ] || { echo 0; return; }
  read -r count last < "$BACKEND_FAIL_STATE" || { echo 0; return; }
  case "$count" in ''|*[!0-9]*) echo 0; return ;; esac
  case "$last" in ''|*[!0-9]*) echo 0; return ;; esac
  if [ "$count" -lt 3 ]; then echo 0; return; fi
  exp=$((count - 3)); [ "$exp" -gt 4 ] && exp=4
  wait=$((120 << exp)); [ "$wait" -gt 1800 ] && wait=1800
  now=$(date +%s)
  remain=$((last + wait - now))
  [ "$remain" -lt 0 ] && remain=0
  echo "$remain"
}

note_backend_restart_result() { # $1 = ok|fail
  if [ "$1" = "ok" ]; then rm -f "$BACKEND_FAIL_STATE"; return; fi
  local count=0 last=0
  if [ -f "$BACKEND_FAIL_STATE" ]; then read -r count last < "$BACKEND_FAIL_STATE" || true; fi
  case "$count" in ''|*[!0-9]*) count=0 ;; esac
  echo "$((count + 1)) $(date +%s)" > "$BACKEND_FAIL_STATE"
}

# Account-fix 2026-12-09: RELEASE binary. The debug build's Argon2
# made register/login take 2.5-5.7s (12s under load), users retried,
# and the retries cascaded into 409s + lockout. Debug is only a
# logged fallback if the release binary is missing.
if MARKER=$(migrating_marker); then
  log "backend migrating (marker $MARKER) — not restarting"
elif health_ok http://127.0.0.1:3001/health; then
  note_backend_restart_result ok
else
  BACKOFF=$(backend_backoff_remaining)
  if [ "$BACKOFF" -gt 0 ]; then
    log "backend down but in restart backoff (${BACKOFF}s left after repeated failures — check /tmp/nook-backend.log) — not restarting"
  else
    log "backend down — restarting"
    # systemd supervision (2026-12-29): backend/frontend are units with
    # Restart=always + WantedBy=default.target, so crashes and VM
    # reboots self-restore in seconds. Watchdog must restart via
    # systemctl, never pkill+nohup against the unit (port fight /
    # crash loop). After a VM replacement /etc/systemd/system is
    # wiped: reinstall the unit from systemd/ first, same pattern as
    # nook-tunnel below. nohup remains only as last-resort fallback.
    if [ ! -f /etc/systemd/system/nook-backend.service ] && [ -f "$NOOK/systemd/nook-backend.service" ]; then
      cp "$NOOK/systemd/nook-backend.service" /etc/systemd/system/ && systemctl daemon-reload && systemctl enable nook-backend.service >/dev/null 2>&1
      log "backend: installed nook-backend.service"
    fi
    if [ -f /etc/systemd/system/nook-backend.service ]; then
      systemctl reset-failed nook-backend.service >/dev/null 2>&1 || true
      systemctl restart nook-backend.service >/dev/null 2>&1 || true
    else
      pkill -f "target/(debug|release)/nook-backend" 2>/dev/null || true
      sleep 1
      cd "$NOOK/backend" || exit 1
      set -a; . "$NOOK/.live-env"; set +a
      BACKEND_BIN="./target/release/nook-backend"
      if [ ! -x "$BACKEND_BIN" ]; then
        log "release binary missing — falling back to DEBUG (slow Argon2)"
        BACKEND_BIN="./target/debug/nook-backend"
      fi
      PORT=3001 nohup "$BACKEND_BIN" >> /tmp/nook-backend.log 2>&1 9>&- &
    fi
    sleep 4
    if MARKER=$(migrating_marker); then
      # Slow migration after restart is not a failed restart: don't
      # burn the health window or count it toward backoff.
      log "backend migrating after restart (marker $MARKER) — waiting, not a failure"
    elif health_ok http://127.0.0.1:3001/health; then
      log "backend back up"
      note_backend_restart_result ok
    else
      log "backend restart FAILED"
      note_backend_restart_result fail
    fi
  fi
fi

# --- frontend :3000 ---
if ! health_ok http://127.0.0.1:3000/; then
  log "frontend down — restarting"
  # systemd supervision (2026-12-29): see backend note above.
  if [ ! -f /etc/systemd/system/nook-frontend.service ] && [ -f "$NOOK/systemd/nook-frontend.service" ]; then
    cp "$NOOK/systemd/nook-frontend.service" /etc/systemd/system/ && systemctl daemon-reload && systemctl enable nook-frontend.service >/dev/null 2>&1
    log "frontend: installed nook-frontend.service"
  fi
  if [ -f /etc/systemd/system/nook-frontend.service ]; then
    systemctl reset-failed nook-frontend.service >/dev/null 2>&1 || true
    systemctl restart nook-frontend.service >/dev/null 2>&1 || true
  else
    pkill -f "node server[.]mjs" 2>/dev/null || true
    sleep 1
    cd "$NOOK" || exit 1
    TRUST_PROXY=loopback PORT=3000 BACKEND_URL=http://127.0.0.1:3001 nohup node server.mjs >> /tmp/nook-frontend.log 2>&1 9>&- &
  fi
  sleep 3
  if health_ok http://127.0.0.1:3000/; then
    log "frontend back up"
  else
    log "frontend restart FAILED"
  fi
fi

# --- tunnel (Cloudflare named tunnel, permanent URL) ---
# Mahin order 2026-12-09: Pinggy retired. Public hostname
# nook.npcautomators.com -> http://localhost:3000 via cloudflared
# (nook-tunnel.service, locally-managed: credentials JSON + config in
# systemd/, 0600, same egress pattern as sarah-tunnel). Until the
# credentials file exists the unit is NOT started (no crash loop) and
# the old Pinggy process is left alone so the site stays live; once
# the tunnel answers publicly the watchdog writes the permanent URL
# and kills Pinggy for good.
PUBLIC_URL="https://nook.npcautomators.com"
UNIT_SRC="$NOOK/systemd/nook-tunnel.service"
UNIT_DST=/etc/systemd/system/nook-tunnel.service
CRED_FILE=$(ls "$NOOK"/systemd/[0-9a-f]*-[0-9a-f]*-[0-9a-f]*-[0-9a-f]*-[0-9a-f]*.json 2>/dev/null | head -1)
token_ok=0
if [ -n "$CRED_FILE" ] && [ -s "$CRED_FILE" ] && [ -s "$NOOK/systemd/cloudflared-nook.yml" ]; then
  token_ok=1
fi
if [ "$token_ok" -eq 1 ]; then
  # nook-tunnel's private resolv.conf points at 127.0.0.1 — cloudflared
  # SRV edge discovery needs sarah-dnsfwd (DoH forwarder). After a VM
  # replacement /etc/systemd/system is wiped; if dnsfwd is missing the
  # tunnel crash-loops and the public site 530s (2026-12-09 12:18
  # Dhaka, fixed manually). Ensure it FIRST, same install pattern.
  DNSFWD_SRC="$HOME/workspace/SARAH/systemd/sarah-dnsfwd.service"
  DNSFWD_DST=/etc/systemd/system/sarah-dnsfwd.service
  if [ -f "$DNSFWD_SRC" ] && ! cmp -s "$DNSFWD_SRC" "$DNSFWD_DST" 2>/dev/null; then
    cp "$DNSFWD_SRC" "$DNSFWD_DST" && systemctl daemon-reload && systemctl enable sarah-dnsfwd.service >/dev/null 2>&1
    log "tunnel: installed sarah-dnsfwd.service (nook-tunnel dependency)"
  fi
  if ! systemctl is-active --quiet sarah-dnsfwd.service; then
    log "tunnel: sarah-dnsfwd down — starting (nook-tunnel dependency)"
    systemctl start sarah-dnsfwd.service >/dev/null 2>&1
    sleep 2
    if systemctl is-active --quiet sarah-dnsfwd.service; then
      log "tunnel: sarah-dnsfwd back up"
    else
      log "tunnel: sarah-dnsfwd restart FAILED"
    fi
  fi
  # sarah-dnsfwd maps the Cloudflare edge hostnames to 127.0.0.1, so
  # cloudflared dials 127.0.0.1:7844 — sarah-relay must be listening
  # there. After a VM replacement the relay unit is wiped too and the
  # public site 530s until it is restored (2026-12-15 17:38 Dhaka,
  # fixed manually). Ensure it the same way as dnsfwd, before starting
  # the tunnel.
  RELAY_SRC="$HOME/workspace/SARAH/systemd/sarah-relay.service"
  RELAY_DST=/etc/systemd/system/sarah-relay.service
  if [ -f "$RELAY_SRC" ] && ! cmp -s "$RELAY_SRC" "$RELAY_DST" 2>/dev/null; then
    cp "$RELAY_SRC" "$RELAY_DST" && systemctl daemon-reload && systemctl enable sarah-relay.service >/dev/null 2>&1
    log "tunnel: installed sarah-relay.service (nook-tunnel dependency)"
  fi
  if ! systemctl is-active --quiet sarah-relay.service; then
    log "tunnel: sarah-relay down — starting (nook-tunnel dependency)"
    systemctl start sarah-relay.service >/dev/null 2>&1
    sleep 2
    if systemctl is-active --quiet sarah-relay.service; then
      log "tunnel: sarah-relay back up"
    else
      log "tunnel: sarah-relay restart FAILED"
    fi
  fi
  if ! cmp -s "$UNIT_SRC" "$UNIT_DST" 2>/dev/null; then
    cp "$UNIT_SRC" "$UNIT_DST" && systemctl daemon-reload && systemctl enable nook-tunnel.service >/dev/null 2>&1
    log "tunnel: installed nook-tunnel.service"
  fi
  if ! systemctl is-active --quiet nook-tunnel.service; then
    log "tunnel down — starting nook-tunnel.service"
    systemctl start nook-tunnel.service >/dev/null 2>&1
    sleep 5
  fi
  # Public check with retries (2026-12-22): a single curl ~6s after
  # tunnel start logged "tunnel restart FAILED" twice in one day
  # (15:38Z, 17:14Z) while the tunnel came up seconds later — each
  # false FAILED woke Mahin with a down alert for a recovering site.
  # Retry for up to ~1 minute before declaring failure; flock above
  # keeps the 2-minute cron from overlapping this wait.
  public_ok=0
  for i in 1 2 3 4 5 6; do
    if curl -sf --max-time 10 -x "$PROXY" "$PUBLIC_URL/" >/dev/null 2>&1; then
      public_ok=1
      break
    fi
    [ "$i" -lt 6 ] && sleep 5
  done
  if [ "$public_ok" -eq 1 ]; then
    if [ "$(cat "$URL_FILE" 2>/dev/null)" != "$PUBLIC_URL" ]; then
      echo "$PUBLIC_URL" > "$URL_FILE"
      log "tunnel back up: $PUBLIC_URL"
    fi
    # Cloudflare is live — Pinggy must not run anymore.
    if pgrep -f "a[.]pinggy[.]io" >/dev/null 2>&1; then
      pkill -f "a[.]pinggy[.]io" 2>/dev/null || true
      log "pinggy tunnel killed (Cloudflare live)"
    fi
  else
    log "tunnel restart FAILED (public URL not answering)"
  fi
else
  log "tunnel: waiting for Cloudflare tunnel credentials in systemd/"
fi

# P0-3 (2026-12-29): post-restore smoke test — portals, config
# posture, OAuth start, DB. Logged, never blocks the watchdog.
SMOKE_OUT=$(bash "$HOME/workspace/nook/scripts/smoke-test.sh" 2>&1) && SMOKE_RC=0 || SMOKE_RC=$?
log "smoke-test rc=$SMOKE_RC: $(echo "$SMOKE_OUT" | grep -E '^(FAIL|SMOKE)' | tr '\n' ';')"
