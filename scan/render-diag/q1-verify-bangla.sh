#!/bin/bash
# Q1 Loop 15 — Fix 2 verification: Bangla search.
# Expects the new backend deployed (watchdog-live.sh). Logs to q1-verify-bangla.log.
set -u
cd "$(dirname "$0")"
BASE="${BASE:-http://localhost:3001}"
LOG="q1-verify-bangla.log"
exec > >(tee "$LOG") 2>&1
q() { curl -s "$BASE/api/v1/products?q=$(python3 -c "import urllib.parse,sys; print(urllib.parse.quote(sys.argv[1]))" "$1")&limit=5" | jq -r '.total'; }
echo "== Fix 2: Bangla search =="
echo "q=saree total:  $(q saree)"
echo "q=শাড়ি total: $(q শাড়ি)"
echo "q=শার্ট total:  $(q শার্ট)"
echo "q=sweater total: $(q sweater)"
echo "--- first result for q=শাড়ি ---"
curl -s "$BASE/api/v1/products?q=$(python3 -c "import urllib.parse; print(urllib.parse.quote('শাড়ি'))")&limit=3" | jq -r '.items[]?.name'
echo "--- suggestions q=শাড়ি ---"
curl -s "$BASE/api/v1/search/suggestions?q=$(python3 -c "import urllib.parse; print(urllib.parse.quote('শাড়ি'))")" | jq -r '.data[]?.text'
echo "--- assertions ---"
[ "$(q শাড়ি)" = "$(q saree)" ] && [ "$(q শাড়ি)" != "0" ] && echo "PASS: Bangla saree == Latin saree, non-zero" || echo "FAIL: Bangla/Latin mismatch"
[ "$(q শার্ট)" != "0" ] && echo "PASS: শার্ট finds shirts" || echo "FAIL: শার্ট returns 0"
