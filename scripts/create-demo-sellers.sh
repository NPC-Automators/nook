#!/usr/bin/env bash
# create-demo-sellers.sh — Nook demo-seller runbook (seller-KYC rebuild, 2026-11-29).
#
# Creates the three demo sellers ONLY through the real registration +
# KYC + admin-review workflow — real API calls against a running backend,
# exactly the journey a real seller takes. NO SQL, NO direct DB writes,
# NO seed. (The old `seed_demo_seller` / `SEED_DEMO_USERS` path is retired;
# this runbook replaces it.)
#
# Per seller: POST /api/v1/seller/register (full 6-step payload incl. all
# migration-011 profile fields) -> POST /api/v1/auth/login (real JWT) ->
# POST /api/v1/seller/kyc/documents (DEMO placeholder files) ->
# POST /api/v1/seller/admin/kyc/:store_id/review (demo admin).
#
# The three demo sellers (all share DEMO_PASSWORD, shown in auth.js):
#   1. demo-seller@nook.demo          Demo Store          marketplace  -> APPROVED
#   2. demo-direct-seller@nook.demo   Demo Direct Store   direct       -> PENDING (incomplete set)
#   3. demo-business-seller@nook.demo Demo Business Store marketplace  -> REJECTED (demo reason)
#
# KYC documents are clearly-labelled DEMO placeholders generated here:
# solid-colour PNGs with the text "DEMO — NOT A REAL DOCUMENT" rendered
# on them, and a 2 s black MP4 with the same text burned in. They pass
# the server's magic-byte checks (real PNG / MP4 bytes) and are NEVER
# realistic-looking NID cards or certificates. No NID number appears
# anywhere. Rows carry is_demo=1 server-side (the upload endpoint sets
# it for runbook files — see note in upload_doc()).
#
# Demo category ids are real taxonomy departments, verified against
# backend/seed-taxonomy.json: "women", "tech", "home". (The contract
# draft said "electronics" / "home-living" — those ids do not exist.)
#
# Prerequisites (run once, before this script):
#   1. A backend on a FRESH database with taxonomy seeded only, e.g.:
#        DATABASE_URL=sqlite:///tmp/nook-demo/test.db?mode=rwc \
#          cargo run --bin seed -- /path/to/backend/seed-taxonomy.json
#      (never run --catalog against a DB the user will see; never run
#      this runbook against the real backend/nook.db.)
#   2. The demo admin exists (one-off operator step — the single
#      exception to "no seed": no UI can create the first admin):
#        DATABASE_URL=sqlite:///tmp/nook-demo/test.db?mode=rwc \
#          cargo run --bin seed -- --create-demo-admin
#      (admin@nook.demo / Demo-Admin-2026!)
#   3. The backend running against that same DB, e.g.:
#        DATABASE_URL=sqlite:///tmp/nook-demo/test.db?mode=rwc NOOK_DEV=1 \
#          PORT=3001 cargo run --bin nook-backend
#      (run it from a scratch cwd so uploads land outside the repo.)
#
# Usage:
#   scripts/create-demo-sellers.sh [BASE_URL]
#   BASE_URL env (default http://127.0.0.1:3001) or first argument.
#
# Env overrides:
#   DEMO_PASSWORD        shared demo-seller password (default Demo-Seller-2026!)
#   DEMO_ADMIN_EMAIL     (default admin@nook.demo)
#   DEMO_ADMIN_PASSWORD  (default Demo-Admin-2026!)
#   DEMO_PROVE_RESUBMIT  1 (default) = prove the rejected -> resubmit ->
#                        under_review loop on seller #3, then reject again
#                        so the final demo state stays REJECTED. 0 = skip.
#   DEMO_KEEP_FILES      1 = keep the generated placeholder files in
#                        $DEMO_TMPDIR for inspection; default 0 (deleted).
#
# Idempotent-ish: re-running against an existing demo email gets the
# neutral 409 from register and continues with login; uploads supersede
# the previous document of the same kind; review steps are skipped when
# the store is already in the target state.
#
# Exit code: 0 only when all three sellers end in their target KYC state
# and every verification check in §verify passes.

set -euo pipefail

BASE_URL="${1:-${BASE_URL:-http://127.0.0.1:3001}}"
BASE_URL="${BASE_URL%/}"
# Scan 2026-12-18 (Ops): default target was the live backend
# (:3001) and this script writes demo data. Live ports require
# explicit NOOK_ALLOW_LIVE=1; otherwise use an isolated backend.
case "$BASE_URL" in
  *:3000|*:3000/*|*:3001|*:3001/*)
    if [ "${NOOK_ALLOW_LIVE:-}" != "1" ]; then
      echo "Refusing to run against live-looking BASE_URL=$BASE_URL (set NOOK_ALLOW_LIVE=1 explicitly, or point at an isolated backend)." >&2
      exit 2
    fi
    ;;
esac
DEMO_PASSWORD="${DEMO_PASSWORD:-Demo-Seller-2026!}"
DEMO_ADMIN_EMAIL="${DEMO_ADMIN_EMAIL:-admin@nook.demo}"
DEMO_ADMIN_PASSWORD="${DEMO_ADMIN_PASSWORD:-Demo-Admin-2026!}"
DEMO_PROVE_RESUBMIT="${DEMO_PROVE_RESUBMIT:-1}"
DEMO_KEEP_FILES="${DEMO_KEEP_FILES:-0}"

REJECT_REASON="Demo rejection — the trade license photo was unreadable. Please re-upload a clearer photo."

for cmd in curl jq python3 ffmpeg; do
    command -v "$cmd" >/dev/null 2>&1 || { echo "ERROR: required tool '$cmd' not found in PATH" >&2; exit 1; }
done
python3 -c "import PIL" 2>/dev/null || { echo "ERROR: python3 PIL (Pillow) is required to render the DEMO placeholder images" >&2; exit 1; }

WORKDIR="$(mktemp -d "${TMPDIR:-/tmp}/nook-demo-kyc.XXXXXX")"
if [ "$DEMO_KEEP_FILES" = "0" ]; then
    trap 'rm -rf "$WORKDIR"' EXIT
else
    echo "DEMO_KEEP_FILES=1 — generated placeholder files kept in: $WORKDIR"
fi

# ---------------------------------------------------------------------------
# Demo placeholder files (clearly labelled, magic-byte-valid, never realistic)
# ---------------------------------------------------------------------------
# Images: 800x500 PNG, pale-yellow background, red "DEMO — NOT A REAL
# DOCUMENT" banner + kind + store slug. Video: the same frame encoded as
# a 2 s black MP4 (libx264, yuv420p) — a real playable file, not just an
# ftyp header. Filenames contain "demo-".

gen_demo_files() {
    local slug="$1"
    python3 - "$WORKDIR" "$slug" <<'PYEOF'
import sys
from PIL import Image, ImageDraw, ImageFont

workdir, slug = sys.argv[1], sys.argv[2]
BANNER = "DEMO — NOT A REAL DOCUMENT"
try:
    _dejavu_bold = "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf"
    _dejavu = "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"
    font_mid = ImageFont.truetype(_dejavu, 30)

    def fit(text, width, start):
        # Shrink until the text fits inside the frame (no clipping).
        probe = ImageDraw.Draw(Image.new("RGB", (1, 1)))
        size = start
        while size > 10:
            f = ImageFont.truetype(_dejavu_bold, size)
            if probe.textlength(text, font=f) <= width - 40:
                return f
            size -= 2
        return ImageFont.truetype(_dejavu_bold, 10)
except OSError:
    fit = lambda text, width, start: ImageFont.load_default()  # noqa: E731
    font_mid = ImageFont.load_default()

labels = {
    "nid_front": "NID CARD — FRONT",
    "nid_back": "NID CARD — BACK",
    "owner_photo": "OWNER PHOTO",
    "trade_license": "STORE CERTIFICATE / TRADE LICENSE",
}
for kind, title in labels.items():
    img = Image.new("RGB", (800, 500), (255, 243, 180))
    d = ImageDraw.Draw(img)
    d.rectangle([0, 0, 800, 90], fill=(200, 30, 30))
    d.text((20, 20), BANNER, fill=(255, 255, 255), font=fit(BANNER, 800, 44))
    d.text((20, 160), title, fill=(60, 60, 60), font=fit(title, 800, 44))
    d.text((20, 240), f"Demo placeholder for: {kind}", fill=(60, 60, 60), font=font_mid)
    d.text((20, 290), f"Store: {slug} (Nook demo data)", fill=(60, 60, 60), font=font_mid)
    d.text((20, 340), "No personal data. No NID number.", fill=(60, 60, 60), font=font_mid)
    img.save(f"{workdir}/demo-{slug}-{kind}.png", "PNG")

# Video frame: same warning, dark background, for the verification video.
img = Image.new("RGB", (640, 360), (20, 20, 20))
d = ImageDraw.Draw(img)
d.rectangle([0, 0, 640, 70], fill=(200, 30, 30))
d.text((16, 14), BANNER, fill=(255, 255, 255), font=fit(BANNER, 640, 44))
d.text((16, 150), "VERIFICATION VIDEO", fill=(255, 243, 180), font=fit("VERIFICATION VIDEO", 640, 44))
d.text((16, 210), f"Demo placeholder — store: {slug}", fill=(200, 200, 200), font=font_mid)
d.text((16, 250), "No personal data. No NID number.", fill=(200, 200, 200), font=font_mid)
img.save(f"{workdir}/demo-{slug}-verification_video.png", "PNG")
PYEOF
    # Encode the frame as a real 2 s MP4 (libx264 if present, else mpeg4).
    if ffmpeg -hide_banner -loglevel error -encoders 2>/dev/null | grep -q " libx264 "; then
        ffmpeg -hide_banner -loglevel error -y -loop 1 \
            -i "$WORKDIR/demo-$slug-verification_video.png" \
            -t 2 -c:v libx264 -pix_fmt yuv420p -r 30 \
            "$WORKDIR/demo-$slug-verification_video.mp4"
    else
        ffmpeg -hide_banner -loglevel error -y -loop 1 \
            -i "$WORKDIR/demo-$slug-verification_video.png" \
            -t 2 -c:v mpeg4 -pix_fmt yuv420p -r 30 \
            "$WORKDIR/demo-$slug-verification_video.mp4"
    fi
    # Sanity: PNG magic + MP4 ftyp magic, the same bytes the server checks.
    python3 - "$WORKDIR" "$slug" <<'PYEOF'
import sys
workdir, slug = sys.argv[1], sys.argv[2]
for kind in ("nid_front", "nid_back", "owner_photo", "trade_license"):
    b = open(f"{workdir}/demo-{slug}-{kind}.png", "rb").read(8)
    assert b == b"\x89PNG\r\n\x1a\n", f"{kind}: not a PNG"
b = open(f"{workdir}/demo-{slug}-verification_video.mp4", "rb").read(8)
assert b[4:8] == b"ftyp", "verification video: no ftyp box"
print(f"  demo files OK for {slug} (4 PNG + 1 MP4, magic bytes verified)")
PYEOF
}

# ---------------------------------------------------------------------------
# HTTP helpers — fail loudly, never silently continue on a wrong status.
# ---------------------------------------------------------------------------
# call <expected_status> <method> <path> [token] [json_body]
# Prints the response body on stdout; exits 1 on unexpected status.
call() {
    local expected="$1" method="$2" path="$3" token="${4:-}" body="${5:-}"
    local args=(-sS -w "\n%{http_code}" -X "$method" "$BASE_URL$path")
    [ -n "$token" ] && args+=(-H "Authorization: Bearer $token")
    [ -n "$body" ] && args+=(-H "Content-Type: application/json" -d "$body")
    local out http_code resp
    out="$(curl "${args[@]}")"
    http_code="${out##*$'\n'}"
    resp="${out%$'\n'*}"
    if [ "$http_code" != "$expected" ]; then
        echo "ERROR: $method $path — expected HTTP $expected, got $http_code" >&2
        echo "$resp" | jq . 2>/dev/null || echo "$resp" >&2
        exit 1
    fi
    printf '%s' "$resp"
}

# call_any <method> <path> [token] [json_body] — prints "<code> <body>".
call_any() {
    local method="$1" path="$2" token="${3:-}" body="${4:-}"
    local args=(-sS -w "\n%{http_code}" -X "$method" "$BASE_URL$path")
    [ -n "$token" ] && args+=(-H "Authorization: Bearer $token")
    [ -n "$body" ] && args+=(-H "Content-Type: application/json" -d "$body")
    curl "${args[@]}"
}

login() { # login <email> <password> -> prints JWT
    local resp token
    resp="$(call 200 POST /api/v1/auth/login "" "{\"email\":\"$1\",\"password\":\"$2\"}")"
    token="$(printf '%s' "$resp" | jq -r '.data.token')"
    [ -n "$token" ] && [ "$token" != "null" ] || { echo "ERROR: no token in login response for $1" >&2; exit 1; }
    printf '%s' "$token"
}

register_seller() { # register_seller <json payload> — 200, or 409 if it already exists
    local out http_code resp
    out="$(call_any POST /api/v1/seller/register "" "$1")"
    http_code="${out##*$'\n'}"
    resp="${out%$'\n'*}"
    case "$http_code" in
        200) echo "  registered (200)" ;;
        409) echo "  already exists (409) — continuing with login" ;;
        *) echo "ERROR: POST /seller/register — expected 200/409, got $http_code" >&2
           echo "$resp" | jq . 2>/dev/null || echo "$resp" >&2; exit 1 ;;
    esac
}

upload_doc() { # upload_doc <seller_token> <slug> <kind> -> prints document id
    local token="$1" slug="$2" kind="$3" file ext
    if [ "$kind" = "verification_video" ]; then
        file="$WORKDIR/demo-$slug-verification_video.mp4"; ext="mp4"
    else
        file="$WORKDIR/demo-$slug-$kind.png"; ext="png"
    fi
    local out http_code resp doc_id
    out="$(curl -sS -w "\n%{http_code}" -X POST "$BASE_URL/api/v1/seller/kyc/documents" \
        -H "Authorization: Bearer $token" \
        -F "kind=$kind" -F "file=@$file;type=$( [ "$ext" = mp4 ] && echo video/mp4 || echo image/png)")"
    http_code="${out##*$'\n'}"
    resp="${out%$'\n'*}"
    if [ "$http_code" != "201" ]; then
        echo "ERROR: KYC upload $kind for $slug — expected 201, got $http_code" >&2
        echo "$resp" | jq . 2>/dev/null || echo "$resp" >&2; exit 1
    fi
    doc_id="$(printf '%s' "$resp" | jq -r '.data.id')"
    # is_demo is decided SERVER-side from the uploader's JWT email
    # (@nook.demo accounts only — see upload_kyc_document): the runbook
    # logs in as demo-*@nook.demo, so its placeholder files land with
    # is_demo=1; no client field can set the flag.
    printf '%s' "$resp" | jq -e '.data.is_demo == true' >/dev/null \
        || { echo "ERROR: uploaded $kind for $slug did not come back is_demo=true: $resp" >&2; exit 1; }
    echo "  uploaded $kind -> 201 (id $doc_id, is_demo=1)" >&2
    printf '%s' "$doc_id"
}

kyc_status() { # kyc_status <seller_token> -> status string
    call 200 GET /api/v1/seller/kyc "$1" | jq -r '.data.status'
}

admin_kyc_status() { # admin_kyc_status <admin_token> <store_id> -> status string
    call 200 GET "/api/v1/seller/admin/kyc/$2" "$1" | jq -r '.data.status'
}

review() { # review <admin_token> <store_id> <approve|reject> [reason]
    local token="$1" store="$2" decision="$3" reason="${4:-}" body
    if [ "$decision" = "reject" ]; then
        body="$(jq -n --arg d "$decision" --arg r "$reason" '{decision: $d, reason: $r}')"
    else
        body="$(jq -n --arg d "$decision" '{decision: $d}')"
    fi
    call 200 POST "/api/v1/seller/admin/kyc/$store/review" "$token" "$body" >/dev/null
    echo "  admin review: $decision $store"
}

expect_kyc_status() { # expect_kyc_status <seller_token> <store> <expected>
    local got
    got="$(kyc_status "$1")"
    [ "$got" = "$3" ] || { echo "ERROR: $2 KYC status is '$got', expected '$3'" >&2; exit 1; }
    echo "  KYC status: $got (as expected)"
}

# ---------------------------------------------------------------------------
# Seller payloads — full 6-step registration incl. all 011 profile fields.
# Phones are 01XXXXXXXXX-shaped DEMO numbers; payout accounts are demo.
# ---------------------------------------------------------------------------
PAYLOAD_1='{
  "account": {"name": "Demo Seller", "email": "demo-seller@nook.demo", "password": "'"$DEMO_PASSWORD"'", "phone": "01711111111"},
  "store_type": "marketplace", "agreement_accepted": true,
  "store": {"name": "Demo Store", "slug": "demo-store",
    "description": "Demo store for Nook — clearly demo data, no real products.",
    "phone": "01711111111", "address": "House 1, Road 1, Dhanmondi, Dhaka, Bangladesh"},
  "payout": {"method": "bKash", "account": "01711111111"},
  "country": "Bangladesh", "seller_type": "Individual",
  "brand_auth": false, "brand_type": "Own brand", "categories": ["women"]
}'

PAYLOAD_2='{
  "account": {"name": "Demo Direct Seller", "email": "demo-direct-seller@nook.demo", "password": "'"$DEMO_PASSWORD"'", "phone": "01822222222"},
  "store_type": "direct", "agreement_accepted": true,
  "store": {"name": "Demo Direct Store", "slug": "demo-direct-store",
    "description": "Demo direct store — demo data only.",
    "phone": "01822222222", "address": "House 2, Road 2, Banani, Dhaka, Bangladesh"},
  "payout": {"method": "Nagad", "account": "01822222222"},
  "country": "Bangladesh", "seller_type": "Individual",
  "brand_auth": true, "brand_type": "Both", "categories": ["tech"]
}'

PAYLOAD_3='{
  "account": {"name": "Demo Business Seller", "email": "demo-business-seller@nook.demo", "password": "'"$DEMO_PASSWORD"'", "phone": "01933333333"},
  "store_type": "marketplace", "agreement_accepted": true,
  "store": {"name": "Demo Business Store", "slug": "demo-business-store",
    "description": "Demo business store — demo data only.",
    "phone": "01933333333", "address": "House 3, Road 3, Gulshan, Dhaka, Bangladesh"},
  "payout": {"method": "Bank transfer", "account": "1234567890123"},
  "country": "Bangladesh", "seller_type": "Business",
  "company_name": "Demo Business Ltd.", "company_address": "House 3, Road 3, Gulshan, Dhaka, Bangladesh",
  "tax_number": "DEMO-TAX-0000", "rep_name": "Demo Rep", "rep_id": "DEMO-ID-0000",
  "brand_auth": true, "brand_type": "Other brands", "categories": ["home"]
}'

echo "== Nook demo-seller runbook =="
echo "Backend: $BASE_URL"
echo "Health check..."
call 200 GET /health >/dev/null
echo "  backend OK"

echo "== Demo admin login ($DEMO_ADMIN_EMAIL) =="
ADMIN_TOKEN="$(login "$DEMO_ADMIN_EMAIL" "$DEMO_ADMIN_PASSWORD")" \
    || { echo "ERROR: demo admin login failed — run the one-off step first:" >&2
         echo "  cargo run --bin seed -- --create-demo-admin   (same DATABASE_URL as the backend)" >&2; exit 1; }
echo "  admin JWT OK (this is the single seed exception: no UI creates the first admin)"

# ---------------------------------------------------------------------------
# Seller #1 — Demo Store (marketplace) — full KYC set -> APPROVED
# ---------------------------------------------------------------------------
echo
echo "== [1/3] demo-seller@nook.demo — Demo Store (marketplace) -> APPROVED =="
gen_demo_files demo-store
register_seller "$PAYLOAD_1"
TOKEN_1="$(login demo-seller@nook.demo "$DEMO_PASSWORD")"
echo "  login OK (real JWT)"
for kind in nid_front nid_back owner_photo verification_video trade_license; do
    upload_doc "$TOKEN_1" demo-store "$kind" >/dev/null
done
# State-aware: a fresh seller lands in under_review after the 5th upload
# and is approved below; on a re-run the store is already approved and
# re-uploads deliberately leave it approved (approved is untouched by
# uploads), so there is nothing to review.
case "$(kyc_status "$TOKEN_1")" in
    approved) echo "  already approved — re-uploads left it approved (as designed)" ;;
    under_review) review "$ADMIN_TOKEN" demo-store approve ;;
    rejected)
        echo "  was rejected — resubmitting, then approving"
        call 200 POST /api/v1/seller/kyc/resubmit "$TOKEN_1" '{}' >/dev/null
        review "$ADMIN_TOKEN" demo-store approve ;;
    *) echo "ERROR: demo-store in unexpected state after full upload set" >&2; exit 1 ;;
esac
expect_kyc_status "$TOKEN_1" demo-store approved

# ---------------------------------------------------------------------------
# Seller #2 — Demo Direct Store (direct) — partial KYC set -> PENDING
# ---------------------------------------------------------------------------
echo
echo "== [2/3] demo-direct-seller@nook.demo — Demo Direct Store (direct) -> PENDING =="
gen_demo_files demo-direct-store
register_seller "$PAYLOAD_2"
TOKEN_2="$(login demo-direct-seller@nook.demo "$DEMO_PASSWORD")"
echo "  login OK (real JWT)"
for kind in nid_front owner_photo; do
    upload_doc "$TOKEN_2" demo-direct-store "$kind" >/dev/null
done
# Incomplete set: status stays pending; missing_kinds names the rest.
MISSING_2="$(call 200 GET /api/v1/seller/kyc "$TOKEN_2" | jq -r '.data.missing_kinds | sort | join(",")')"
echo "  missing_kinds: $MISSING_2"
[ "$MISSING_2" = "nid_back,trade_license,verification_video" ] \
    || { echo "ERROR: unexpected missing_kinds for demo-direct-store: $MISSING_2" >&2; exit 1; }
expect_kyc_status "$TOKEN_2" demo-direct-store pending

# ---------------------------------------------------------------------------
# Seller #3 — Demo Business Store (marketplace) — full KYC set -> REJECTED
# ---------------------------------------------------------------------------
echo
echo "== [3/3] demo-business-seller@nook.demo — Demo Business Store (marketplace) -> REJECTED =="
gen_demo_files demo-business-store
register_seller "$PAYLOAD_3"
TOKEN_3="$(login demo-business-seller@nook.demo "$DEMO_PASSWORD")"
echo "  login OK (real JWT)"
for kind in nid_front nid_back owner_photo verification_video trade_license; do
    upload_doc "$TOKEN_3" demo-business-store "$kind" >/dev/null
done
case "$(admin_kyc_status "$ADMIN_TOKEN" demo-business-store)" in
    rejected) echo "  already rejected — keeping that state (resubmit loop below)" ;;
    under_review|pending)
        expect_kyc_status "$TOKEN_3" demo-business-store under_review
        review "$ADMIN_TOKEN" demo-business-store reject "$REJECT_REASON" ;;
    approved) echo "ERROR: demo-business-store is already approved — cannot demo the rejected state" >&2; exit 1 ;;
esac
expect_kyc_status "$TOKEN_3" demo-business-store rejected
REASON_3="$(call 200 GET /api/v1/seller/kyc "$TOKEN_3" | jq -r '.data.rejection_reason')"
[ "$REASON_3" = "$REJECT_REASON" ] || { echo "ERROR: rejection reason mismatch: $REASON_3" >&2; exit 1; }
echo "  rejection_reason stored as expected"

if [ "$DEMO_PROVE_RESUBMIT" = "1" ]; then
    echo "  -- proving the resubmit loop: re-upload trade_license + resubmit --"
    upload_doc "$TOKEN_3" demo-business-store trade_license >/dev/null
    RESUBMIT="$(call 200 POST /api/v1/seller/kyc/resubmit "$TOKEN_3" '{}')"
    echo "$RESUBMIT" | jq -e '.data.status == "under_review" and .data.rejection_reason == null and .data.can_resubmit == false' >/dev/null \
        || { echo "ERROR: resubmit did not land in under_review with a cleared reason: $RESUBMIT" >&2; exit 1; }
    echo "  resubmit OK: under_review, reason cleared"
    review "$ADMIN_TOKEN" demo-business-store reject "$REJECT_REASON"
    expect_kyc_status "$TOKEN_3" demo-business-store rejected
    echo "  final state restored to REJECTED (demo state preserved)"
fi

# ---------------------------------------------------------------------------
# Verification (§7.0 gate for the KYC case): API responses + file serving.
# ---------------------------------------------------------------------------
echo
echo "== Verification =="
verify_seller() { # verify_seller <token> <other_seller_token> <email> <slug> <expected_status>
    local token="$1" other_token="$2" email="$3" slug="$4" expected="$5" kyc doc_id file_name code other_code
    kyc="$(call 200 GET /api/v1/seller/kyc "$token")"
    echo "$kyc" | jq -e --arg s "$expected" '.data.status == $s' >/dev/null \
        || { echo "ERROR: $slug status mismatch: $kyc" >&2; exit 1; }
    # GET /store carries the same kyc block (full-profile read).
    call 200 GET /api/v1/seller/store "$token" | jq -e --arg s "$expected" '.data.kyc.status == $s' >/dev/null \
        || { echo "ERROR: $slug GET /store kyc block mismatch" >&2; exit 1; }
    # Every current document serves 200 to its owner...
    doc_id="$(echo "$kyc" | jq -r '.data.documents[0].id')"
    file_name="$(echo "$kyc" | jq -r '.data.documents[0].file_name')"
    code="$(curl -sS -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $token" \
        "$BASE_URL/api/v1/seller/kyc/documents/$doc_id/file")"
    [ "$code" = "200" ] || { echo "ERROR: owner file serve for $slug returned $code, expected 200" >&2; exit 1; }
    # ...404s for another seller (never 403 — no existence oracle)...
    other_code="$(curl -sS -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $other_token" \
        "$BASE_URL/api/v1/seller/kyc/documents/$doc_id/file")"
    [ "$other_code" = "404" ] || { echo "ERROR: other-seller file serve for $slug returned $other_code, expected 404" >&2; exit 1; }
    # ...and the KYC file is NOT publicly servable via /uploads/.
    code="$(curl -sS -o /dev/null -w '%{http_code}' "$BASE_URL/uploads/kyc/$slug/$file_name")"
    [ "$code" = "404" ] || { echo "ERROR: direct /uploads/kyc guess for $slug returned $code, expected 404" >&2; exit 1; }
    echo "  $email ($slug): status=$expected, docs=$(echo "$kyc" | jq '.data.documents | length'), file serves 200 (owner) / 404 (other seller) / 404 (public /uploads)"
}
verify_seller "$TOKEN_1" "$TOKEN_2" demo-seller@nook.demo demo-store approved
verify_seller "$TOKEN_2" "$TOKEN_1" demo-direct-seller@nook.demo demo-direct-store pending
verify_seller "$TOKEN_3" "$TOKEN_2" demo-business-seller@nook.demo demo-business-store rejected

echo
echo "== Demo sellers ready =="
printf '%-32s %-22s %-12s %-10s\n' "EMAIL" "STORE" "TYPE" "KYC"
printf '%-32s %-22s %-12s %-10s\n' "demo-seller@nook.demo" "Demo Store" "marketplace" "approved"
printf '%-32s %-22s %-12s %-10s\n' "demo-direct-seller@nook.demo" "Demo Direct Store" "direct" "pending"
printf '%-32s %-22s %-12s %-10s\n' "demo-business-seller@nook.demo" "Demo Business Store" "marketplace" "rejected"
echo "Password (all three): $DEMO_PASSWORD  — one-click demo logins in public/market-assets/auth.js"
echo "Admin: $DEMO_ADMIN_EMAIL (review endpoints only, no admin UI)"
echo "All three states visible: approved / pending (incomplete docs) / rejected (resubmit loop proven)."
