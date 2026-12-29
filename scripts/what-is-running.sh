#!/usr/bin/env bash
# "What is running and why" (P2-9, 2026-12-29). Local half of the
# check; agent adds active subagents/crons/hooks from runtime
# records. Plain list, no secrets.
set -u
echo "== services =="
for u in nook-backend nook-frontend nook-tunnel sarah-relay sarah-dnsfwd; do
  printf '%s: %s (restarts %s)\n' "$u" \
    "$(systemctl is-active "$u" 2>/dev/null || echo unknown)" \
    "$(systemctl show -p NRestarts --value "$u" 2>/dev/null || echo '?')"
done
echo "== health =="
curl -s --max-time 5 http://127.0.0.1:3001/health || echo "backend unreachable"
echo
echo "== listening ports (3000/3001) =="
ss -tln 2>/dev/null | grep -E ':(3000|3001) ' || echo "none"
echo "== Nook files changed in last hour =="
find "$HOME/workspace/nook" -maxdepth 3 -type f -mmin -60 \
  -not -path '*/target/*' -not -path '*/scan/*' 2>/dev/null | head -30
echo "== uptime =="
uptime
