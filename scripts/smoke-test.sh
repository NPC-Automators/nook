#!/usr/bin/env bash
# Nook post-restart smoke test (P0-3, 2026-12-29).
# Run after every restart/restore (hook + watchdog call this).
# Checks: home + 3 portals, /health config posture, OAuth start
# redirect, DB (via /health). Prints one PASS/FAIL line per check,
# exit 0 only if all pass. No secrets read or printed.
set -u
fail=0
check() { # name expected actual
  if [ "$2" = "$3" ]; then echo "PASS $1 ($3)"; else echo "FAIL $1 (want $2, got $3)"; fail=1; fi
}
code() { curl -s -o /dev/null -w '%{http_code}' --max-time 10 "$1" 2>/dev/null || echo 000; }

check "home"     200 "$(code https://nook.npcautomators.com/)"
seller=$(code https://seller-nook.npcautomators.com/)
case "$seller" in 200|302) echo "PASS seller-portal ($seller)";; *) echo "FAIL seller-portal (got $seller)"; fail=1;; esac
check "affiliate-portal" 200 "$(code https://affiliate-nook.npcautomators.com/)"
check "admin-portal"     200 "$(code https://admin-nook.npcautomators.com/)"

health=$(curl -s --max-time 5 http://127.0.0.1:3001/health 2>/dev/null || echo '{}')
case "$health" in
  *'"status":"ok"'*) echo "PASS backend-health-db" ;;
  *) echo "FAIL backend-health-db ($health)"; fail=1 ;;
esac
case "$health" in
  *'"config":"ok"'*) echo "PASS config-ok" ;;
  *) echo "FAIL config-degraded ($health)"; fail=1 ;;
esac

oauth=$(curl -s -o /dev/null -w '%{http_code} %{redirect_url}' --max-time 10 \
  'https://nook.npcautomators.com/api/v1/auth/google?next=admin' 2>/dev/null || echo '000 ')
case "$oauth" in
  "302 https://accounts.google.com/"*) echo "PASS oauth-start-redirect" ;;
  *) echo "FAIL oauth-start-redirect ($oauth)"; fail=1 ;;
esac

if [ "$fail" = 0 ]; then echo "SMOKE OK"; else echo "SMOKE FAILED"; fi
exit "$fail"
