#!/bin/bash
# Q1 Loop 15 — Fix 1 verification: public platform coupons (no auth).
# Expects the new backend deployed (watchdog-live.sh). Logs to q1-verify-coupons.log.
set -u
cd "$(dirname "$0")"
BASE="${BASE:-http://localhost:3001}"
LOG="q1-verify-coupons.log"
exec > >(tee "$LOG") 2>&1
echo "== Fix 1: GET /api/v1/coupons/public (no auth) =="
code=$(curl -s -o /tmp/q1-pub.json -w "%{http_code}" "$BASE/api/v1/coupons/public")
echo "HTTP $code"
jq -r '.data[] | "\(.code) scope=\(.scope) active=\(.active) stacking=\(.stacking_type) already_redeemed=\(.already_redeemed) already_collected=\(.already_collected)"' /tmp/q1-pub.json
echo "--- assertions ---"
for c in NOOKBF370 NOOKBF500; do
  if jq -e --arg c "$c" '.data[] | select(.code == $c)' /tmp/q1-pub.json >/dev/null; then echo "PASS: $c present"; else echo "FAIL: $c missing"; fi
done
n=$(jq '.data | length' /tmp/q1-pub.json)
echo "total public coupons: $n"
if jq -e '.data[] | select(.scope != "sitewide" or .active != true)' /tmp/q1-pub.json >/dev/null; then echo "FAIL: non-sitewide/inactive coupon leaked"; else echo "PASS: all sitewide + active"; fi
echo "== Control: GET /api/v1/coupons without auth must be 401 =="
curl -s -o /dev/null -w "HTTP %{http_code}\n" "$BASE/api/v1/coupons"
