#!/bin/bash
# Q1 Loop 15 — Fix 5 verification: inventory search ?q=.
# Uses the demo seller (Demo Store, 725 products). Logs to q1-verify-inventory.log.
set -u
cd "$(dirname "$0")"
BASE="${BASE:-http://localhost:3001}"
LOG="q1-verify-inventory.log"
exec > >(tee "$LOG") 2>&1
DEMO_PASS=$(grep -o 'DEMO_SELLER_PASSWORD = "[^"]*"' ~/workspace/nook/public/market-assets/auth.js | cut -d'"' -f2)
TOKEN=$(curl -s -X POST "$BASE/api/v1/auth/login" -H 'Content-Type: application/json' \
  -d "{\"email\":\"demo-seller@nook.demo\",\"password\":\"$DEMO_PASS\"}" | jq -r '.data.token // .data.access_token // empty')
[ -n "$TOKEN" ] || { echo "FAIL: demo login failed"; exit 1; }
echo "demo login OK"
inv() { curl -s "$BASE/api/v1/seller/inventory?q=$(python3 -c "import urllib.parse,sys; print(urllib.parse.quote(sys.argv[1]))" "$1")&per_page=5" -H "Authorization: Bearer $TOKEN"; }
echo "== Fix 5: inventory q =="
echo "q=saree total: $(inv saree | jq -r '.total')"
inv saree | jq -r '.items[]?.name'
echo "q=zzz-no-such total: $(inv zzz-no-such | jq -r '.total')"
echo "q= (blank) total: $(curl -s "$BASE/api/v1/seller/inventory?per_page=1" -H "Authorization: Bearer $TOKEN" | jq -r '.total')"
[ "$(inv saree | jq -r '.total')" != "0" ] && echo "PASS: q=saree finds Demo Store saree(s)" || echo "FAIL: q=saree returns 0"
[ "$(inv zzz-no-such | jq -r '.total')" = "0" ] && echo "PASS: nonsense q returns 0" || echo "FAIL: nonsense q non-zero"
