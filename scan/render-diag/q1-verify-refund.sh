#!/bin/bash
# Q1 Loop 15 — Fix 4 verification: buyer order/invoice expose refund_total.
# Full dispute-refund flow: throwaway buyer buys a Demo Store product (goods >= 780),
# opens a dispute, demo seller resolves with refund 780, buyer order + invoice must
# show refund_total=780. Buyer is deleted at the end (restores Demo Store finances).
# Expects the new backend deployed (watchdog-live.sh). Logs to q1-verify-refund.log.
set -u
cd "$(dirname "$0")"
BASE="${BASE:-http://localhost:3001}"
LOG="q1-verify-refund.log"
exec > >(tee "$LOG") 2>&1
TS=$(date +%s)
EMAIL="q1-refund-$TS@nook.test"
PASS="Q1-Refund-Test-2026!"
DEMO_PASS=$(grep -o 'DEMO_SELLER_PASSWORD = "[^"]*"' ~/workspace/nook/public/market-assets/auth.js | cut -d'"' -f2)

fail() { echo "FAIL: $1"; exit 1; }

# 1. Buyer register + login.
curl -s -X POST "$BASE/api/v1/auth/register" -H 'Content-Type: application/json' \
  -d "{\"name\":\"Q1 Refund Buyer\",\"email\":\"$EMAIL\",\"password\":\"$PASS\"}" > /tmp/q1-reg.json
BTOKEN=$(jq -r '.data.token // empty' /tmp/q1-reg.json)
[ -n "$BTOKEN" ] || { echo "register failed:"; cat /tmp/q1-reg.json; exit 1; }
echo "buyer registered: $EMAIL"

# 2. Pick a Demo Store product priced 780..1500 (goods must cover a 780 refund).
PROD=$(curl -s "$BASE/api/v1/products?store_id=demo-store&limit=100" | jq -r '.items[] | select(.price >= 780 and .price <= 1500) | "\(.id)|\(.price)|\(.name)"' | head -1)
[ -n "$PROD" ] || fail "no Demo Store product in 780..1500"
PID="${PROD%%|*}"; PRICE=$(echo "$PROD" | cut -d'|' -f2); PNAME=$(echo "$PROD" | cut -d'|' -f3-)
echo "product: $PNAME (price $PRICE, id $PID)"

# 3. Address + cart + COD checkout.
ADDR=$(curl -s -X POST "$BASE/api/v1/addresses" -H "Authorization: Bearer $BTOKEN" -H 'Content-Type: application/json' \
  -d '{"recipient":"Q1 Buyer","phone":"01700000001","address_line":"1 Test Road","city":"Dhaka","country":"Bangladesh","state":"Dhaka","postal_code":"1200"}' | jq -r '.data.id // empty')
[ -n "$ADDR" ] || fail "address create failed"
curl -s -X POST "$BASE/api/v1/cart" -H "Authorization: Bearer $BTOKEN" -H 'Content-Type: application/json' \
  -d "{\"product_id\":\"$PID\",\"qty\":1}" > /tmp/q1-cart.json
jq -e '.data' /tmp/q1-cart.json >/dev/null || { echo "cart add failed:"; cat /tmp/q1-cart.json; exit 1; }
ORDER_JSON=$(curl -s -X POST "$BASE/api/v1/checkout" -H "Authorization: Bearer $BTOKEN" -H 'Content-Type: application/json' \
  -d "{\"address_id\":\"$ADDR\",\"payment_method\":\"cod\"}")
OID=$(echo "$ORDER_JSON" | jq -r '.data.orders[0].id // empty')
ONUM=$(echo "$ORDER_JSON" | jq -r '.data.orders[0].order_number // empty')
[ -n "$OID" ] || { echo "checkout failed:"; echo "$ORDER_JSON"; exit 1; }
echo "order placed: $ONUM (id $OID)"

# 4. Buyer opens a refund dispute.
DISP=$(curl -s -X POST "$BASE/api/v1/disputes" -H "Authorization: Bearer $BTOKEN" -H 'Content-Type: application/json' \
  -d "{\"order_id\":\"$OID\",\"type\":\"refund\",\"reason\":\"Q1 verification: item not as described\"}" | jq -r '.data.id // empty')
[ -n "$DISP" ] || fail "dispute open failed"
echo "dispute opened: $DISP"

# 5. Demo seller resolves with refund 780.
STOKEN=$(curl -s -X POST "$BASE/api/v1/auth/login" -H 'Content-Type: application/json' \
  -d "{\"email\":\"demo-seller@nook.demo\",\"password\":\"$DEMO_PASS\"}" | jq -r '.data.token // empty')
[ -n "$STOKEN" ] || fail "demo seller login failed"
curl -s -X POST "$BASE/api/v1/seller/disputes/$DISP/resolve" -H "Authorization: Bearer $STOKEN" -H 'Content-Type: application/json' \
  -d '{"resolution":"refund","refund_amount":780,"note":"Q1 verification refund"}' > /tmp/q1-resolve.json
jq -e '.data.status == "resolved"' /tmp/q1-resolve.json >/dev/null || { echo "resolve failed:"; cat /tmp/q1-resolve.json; exit 1; }
echo "dispute resolved with refund 780"

# 6. Buyer order detail + invoice must show refund_total=780.
REF_ORDER=$(curl -s "$BASE/api/v1/orders/$OID" -H "Authorization: Bearer $BTOKEN" | jq -r '.data.refund_total')
REF_INV=$(curl -s "$BASE/api/v1/orders/$OID/invoice" -H "Authorization: Bearer $BTOKEN" | jq -r '.data.refund_total')
echo "buyer order refund_total: $REF_ORDER (expect 780)"
echo "buyer invoice refund_total: $REF_INV (expect 780)"
[ "$REF_ORDER" = "780" ] && echo "PASS: order detail shows refund_total=780" || echo "FAIL: order detail refund_total=$REF_ORDER"
[ "$REF_INV" = "780" ] && echo "PASS: invoice shows refund_total=780" || echo "FAIL: invoice refund_total=$REF_INV"

# 7. Cleanup: delete the throwaway buyer (removes the order, restores Demo finances).
curl -s -X DELETE "$BASE/api/v1/auth/account" -H "Authorization: Bearer $BTOKEN" -H 'Content-Type: application/json' -d '{"password":"'"$PASS"'"}' | jq -r '.data'
echo "buyer deleted; order $ONUM gone with it"
