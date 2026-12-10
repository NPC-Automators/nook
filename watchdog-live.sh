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
# Account-fix 2026-12-09: RELEASE binary. The debug build's Argon2
# made register/login take 2.5-5.7s (12s under load), users retried,
# and the retries cascaded into 409s + lockout. Debug is only a
# logged fallback if the release binary is missing.
if ! health_ok http://127.0.0.1:3001/health; then
  log "backend down — restarting"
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
  sleep 4
  if health_ok http://127.0.0.1:3001/health; then
    log "backend back up"
  else
    log "backend restart FAILED"
  fi
fi

# --- frontend :3000 ---
if ! health_ok http://127.0.0.1:3000/; then
  log "frontend down — restarting"
  pkill -f "node server[.]mjs" 2>/dev/null || true
  sleep 1
  cd "$NOOK" || exit 1
  TRUST_PROXY=loopback PORT=3000 BACKEND_URL=http://127.0.0.1:3001 nohup node server.mjs >> /tmp/nook-frontend.log 2>&1 9>&- &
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
  # cloudflared edge dials 127.0.0.1:7844 — sarah-relay. VM replacement-e
  # unit hariye gele tunnel "connection refused" retry loop-e thake ar
  # public 530 (2026-12-10 09:03 Dhaka). dnsfwd-er motoi ensure koro,
  # tunnel start-er AGE.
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
  # Tunnel register hote ~1 min lagte pare (relay uthar por retry backoff);
  # ekbar check-e FAILED log dile bhul alarm hoy. 60s porjonto retry.
  public_ok=0
  for _try in 1 2 3 4 5 6; do
    if curl -sf --max-time 10 -x "$PROXY" "$PUBLIC_URL/" >/dev/null 2>&1; then
      public_ok=1
      break
    fi
    sleep 10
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

# --- deploy watchdog (Mahin order 2026-12-10: git push -> instant live) ---
# systemd unit hariye gele (VM replacement) ekhan theke reinstall.
DEPLOY_SRC="$NOOK/systemd/nook-deploy-watch.service"
DEPLOY_DST=/etc/systemd/system/nook-deploy-watch.service
if [ -f "$DEPLOY_SRC" ]; then
  if ! cmp -s "$DEPLOY_SRC" "$DEPLOY_DST" 2>/dev/null; then
    cp "$DEPLOY_SRC" "$DEPLOY_DST" && systemctl daemon-reload && systemctl enable nook-deploy-watch.service >/dev/null 2>&1
    log "deploy-watch: installed nook-deploy-watch.service"
  fi
  if ! systemctl is-active --quiet nook-deploy-watch.service; then
    systemctl start nook-deploy-watch.service >/dev/null 2>&1
    log "deploy-watch: started nook-deploy-watch.service"
  fi
fi
