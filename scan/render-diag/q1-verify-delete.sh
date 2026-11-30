#!/bin/bash
# Q1 Loop 15 — Fix 3 verification: deleting a product removes its image files.
# Uses the demo seller (KYC-approved Demo Store). Creates a draft product,
# uploads a real 1x1 PNG, deletes the product, then GETs the image URL (expect 404).
# Expects the new backend deployed (watchdog-live.sh). Logs to q1-verify-delete.log.
set -u
cd "$(dirname "$0")"
BASE="${BASE:-http://localhost:3001}"
LOG="q1-verify-delete.log"
exec > >(tee "$LOG") 2>&1
DEMO_PASS=$(grep -o 'DEMO_SELLER_PASSWORD = "[^"]*"' ~/workspace/nook/public/market-assets/auth.js | cut -d'"' -f2)
TOKEN=$(curl -s -X POST "$BASE/api/v1/auth/login" -H 'Content-Type: application/json' \
  -d "{\"email\":\"demo-seller@nook.demo\",\"password\":\"$DEMO_PASS\"}" | jq -r '.data.token // .data.access_token // empty')
[ -n "$TOKEN" ] || { echo "FAIL: demo login failed"; exit 1; }
echo "demo login OK"
# Tiny valid 1x1 PNG.
python3 -c "import base64; open('/tmp/q1-test.png','wb').write(base64.b64decode('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='))"
PID=$(curl -s -X POST "$BASE/api/v1/seller/products" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"category":"women","name":"Q1 Delete Test Tote","price":500,"stock":5}' | tee /tmp/q1-prod.json | jq -r '.data.id')
[ -n "$PID" ] && [ "$PID" != "null" ] || { echo "FAIL: product create failed"; cat /tmp/q1-prod.json; exit 1; }
echo "product created: $PID"
IMG_URL=$(curl -s -X POST "$BASE/api/v1/seller/products/$PID/images" -H "Authorization: Bearer $TOKEN" \
  -F "image=@/tmp/q1-test.png;type=image/png" | tee /tmp/q1-img.json | jq -r '.data.url')
[ -n "$IMG_URL" ] && [ "$IMG_URL" != "null" ] || { echo "FAIL: image upload failed"; cat /tmp/q1-img.json; exit 1; }
echo "image uploaded: $IMG_URL"
echo "GET image before delete: $(curl -s -o /dev/null -w '%{http_code}' "$BASE$IMG_URL") (expect 200)"
curl -s -X DELETE "$BASE/api/v1/seller/products/$PID" -H "Authorization: Bearer $TOKEN" | jq -r '.data'
echo "GET image after delete: $(curl -s -o /dev/null -w '%{http_code}' "$BASE$IMG_URL") (expect 404)"
echo "GET product after delete: $(curl -s -o /dev/null -w '%{http_code}' "$BASE/api/v1/products/$PID") (expect 404)"
[ "$(curl -s -o /dev/null -w '%{http_code}' "$BASE$IMG_URL")" = "404" ] && echo "PASS: deleted product image is gone" || echo "FAIL: image still served"
