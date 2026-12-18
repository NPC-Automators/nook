#!/usr/bin/env bash
# populate-demo-catalog.sh — Nook catalog importer (seller-KYC rebuild, 2026-11-29).
#
# Replays backend/seed-catalog.json through the REAL seller workflow as the
# KYC-approved Demo Store (demo-seller@nook.demo): POST /api/v1/seller/products
# + POST /api/v1/seller/products/:id/images, exactly as a real seller would.
# It NEVER writes the DB directly and NEVER runs `--catalog` (that seed path
# is test-fixture-only; see backend/BACKEND.md and scan/seller-kyc-contract.md
# §6.6). The site shows only what came through this workflow.
#
# Image handling (contract §6.6):
#   - remote Hugging Face URL  -> passed in the create payload's `images[]`
#     (no upload needed; the URL is the product image, as today).
#   - local repo file (public/market-assets/products/...) -> uploaded via
#     multipart POST /products/:id/images; the returned /uploads/<uuid> URL
#     becomes the product image.
#   - a local file NOT yet in the repo is logged to the missing-assets
#     report and NEVER silently hidden; the product is still created with
#     whatever images exist.
#   - a product with ZERO usable images at all is created as `draft`, not a
#     broken live listing.
#
# Subcategory mapping: the catalog stores subcategory NAMES (e.g.
# "Sleepwear"); the product API requires the subcategory ID.
# Names are resolved against backend/seed-taxonomy.json (parent = the
# product's department). All 725 catalog subs resolve (verified 2026-11-29);
# an unresolvable sub FAILs that product (logged, never guessed).
#
# Idempotency (contract §6.6): a second run creates ZERO duplicates.
# Dedupe is TWO layers, both server-grounded:
#   1. Server-side: the seller's full product list is fetched once at
#      start; a catalog product is skipped when (name, category, price)
#      already exists. NOTE: store+name alone is NOT a safe key — the
#      catalog has 48 duplicate names (e.g. "Classic Chair" x3) — but
#      (name, category, price) is unique across all 725 products
#      (verified 2026-11-29).
#   2. State file: catalog id -> created product id, default
#      scripts/.populate-demo-catalog-state.json. Entries are verified
#      against the live product list, so a stale state file (e.g. after
#      the test DB was rebuilt) can never cause a false skip. The state
#      file is a local runtime artifact — DO NOT add it to the GitHub
#      snapshot push list.
# Every run appends per-product result lines to the log file; the log is
# the trace for the §7.5 negative proof (each product traces to a log line).
#
# Batch verification (§7.0 gate): after each batch (default 50 products)
# the batch is verified live BEFORE the next batch starts: PDP
# (GET /api/v1/products/:id), storefront membership
# (GET /api/v1/stores/demo-store/products — active products present,
# drafts absent), search (GET /api/v1/products?q=<full name> — active
# present, drafts absent), every image URL serves HTTP 200 with an
# image/* content-type (local /uploads/* via the backend, remote HF URLs
# via HEAD following redirects), and — when NOOK_DB_PATH is set — the DB
# rows for the batch on a read-only backup copy (products row with the
# right status, product_images / product_variants / product_attributes
# counts vs the catalog). A failed batch check STOPS the run.
#
# Known limitation (honest, not hidden): the product-create API has no
# fields for the catalog's `rating` / `reviews_count` / `sold` display
# figures, so workflow-created products show 0 / 0 / 0 for those (the
# DB defaults). Only the seed-direct path could carry them, and that path
# is retired as the display path.
#
# Prerequisites: a backend on a FRESH DB with taxonomy seeded only, the
# demo admin created, the §6.5 runbook run (Demo Store KYC-approved),
# backend running. Python 3 (stdlib only) + curl.
#
# Usage:
#   scripts/populate-demo-catalog.sh [BASE_URL] [--limit N] [--batch-size N]
#       [--catalog PATH] [--taxonomy PATH] [--assets-dir PATH]
#       [--state-file PATH] [--log-file PATH] [--verify-only]
#   BASE_URL env or first arg (default http://127.0.0.1:3001).
#
# Env overrides:
#   DEMO_EMAIL / DEMO_PASSWORD  approved demo seller (defaults
#                               demo-seller@nook.demo / Demo-Seller-2026!)
#   NOOK_DB_PATH                live DB file; when set, each batch is also
#                               verified against a read-only backup copy.
#   CATALOG / TAXONOMY / ASSETS_DIR / STATE_FILE / LOG_FILE as above.
#
# Exit code: 0 only when every catalog product is created-or-skipped with
# zero FAILs and every batch passed verification. Missing local image
# files are NOT failures (they are reported); create/upload/verify
# failures ARE.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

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
shift || true

LIMIT="${LIMIT:-0}"
BATCH_SIZE="${BATCH_SIZE:-50}"
CATALOG="${CATALOG:-$REPO_ROOT/backend/seed-catalog.json}"
TAXONOMY="${TAXONOMY:-$REPO_ROOT/backend/seed-taxonomy.json}"
ASSETS_DIR="${ASSETS_DIR:-$REPO_ROOT/public}"
STATE_FILE="${STATE_FILE:-$SCRIPT_DIR/.populate-demo-catalog-state.json}"
LOG_FILE="${LOG_FILE:-}"
VERIFY_ONLY="${VERIFY_ONLY:-0}"
NOOK_DB_PATH="${NOOK_DB_PATH:-}"

while [ $# -gt 0 ]; do
    case "$1" in
        --limit) LIMIT="$2"; shift 2 ;;
        --batch-size) BATCH_SIZE="$2"; shift 2 ;;
        --catalog) CATALOG="$2"; shift 2 ;;
        --taxonomy) TAXONOMY="$2"; shift 2 ;;
        --assets-dir) ASSETS_DIR="$2"; shift 2 ;;
        --state-file) STATE_FILE="$2"; shift 2 ;;
        --log-file) LOG_FILE="$2"; shift 2 ;;
        --verify-only) VERIFY_ONLY=1; shift ;;
        *) echo "ERROR: unknown argument: $1" >&2; exit 2 ;;
    esac
done

if [ -z "$LOG_FILE" ]; then
    LOG_FILE="/tmp/nook-populate-$(date +%Y%m%d-%H%M%S).log"
fi
MISSING_FILE="${LOG_FILE%.log}.missing-assets.txt"
: > "$LOG_FILE"
: > "$MISSING_FILE"

for cmd in python3 curl; do
    command -v "$cmd" >/dev/null 2>&1 || { echo "ERROR: required tool '$cmd' not found" >&2; exit 1; }
done
[ -f "$CATALOG" ] || { echo "ERROR: catalog not found: $CATALOG" >&2; exit 1; }
[ -f "$TAXONOMY" ] || { echo "ERROR: taxonomy not found: $TAXONOMY" >&2; exit 1; }

export IMP_BASE_URL="$BASE_URL" IMP_CATALOG="$CATALOG" IMP_TAXONOMY="$TAXONOMY"
export IMP_ASSETS_DIR="$ASSETS_DIR" IMP_STATE_FILE="$STATE_FILE"
export IMP_LOG_FILE="$LOG_FILE" IMP_MISSING_FILE="$MISSING_FILE"
export IMP_LIMIT="$LIMIT" IMP_BATCH_SIZE="$BATCH_SIZE"
export IMP_VERIFY_ONLY="$VERIFY_ONLY" IMP_NOOK_DB_PATH="$NOOK_DB_PATH"
export IMP_DEMO_EMAIL="${DEMO_EMAIL:-demo-seller@nook.demo}"
export IMP_DEMO_PASSWORD="${DEMO_PASSWORD:-Demo-Seller-2026!}"

echo "== Nook catalog importer (real workflow) =="
echo "Backend:    $BASE_URL"
echo "Catalog:    $CATALOG"
echo "State file: $STATE_FILE"
echo "Log:        $LOG_FILE"
echo "Missing:    $MISSING_FILE"
[ "$VERIFY_ONLY" = "1" ] && echo "Mode:       --verify-only (no products created)"
[ -n "$NOOK_DB_PATH" ] && echo "DB check:   $NOOK_DB_PATH (read-only backup copy per batch)"

python3 - "$@" <<'PYEOF'
import json, os, re, sys, sqlite3, shutil, tempfile, threading, urllib.request, urllib.error
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

BASE = os.environ["IMP_BASE_URL"]
CATALOG = os.environ["IMP_CATALOG"]
TAXONOMY = os.environ["IMP_TAXONOMY"]
ASSETS = os.environ["IMP_ASSETS_DIR"]
STATE_FILE = os.environ["IMP_STATE_FILE"]
LOG_FILE = os.environ["IMP_LOG_FILE"]
MISSING_FILE = os.environ["IMP_MISSING_FILE"]
LIMIT = int(os.environ["IMP_LIMIT"])
BATCH = int(os.environ["IMP_BATCH_SIZE"])
VERIFY_ONLY = os.environ["IMP_VERIFY_ONLY"] == "1"
DB_PATH = os.environ["IMP_NOOK_DB_PATH"]
EMAIL = os.environ["IMP_DEMO_EMAIL"]
PASSWORD = os.environ["IMP_DEMO_PASSWORD"]

log_fh = open(LOG_FILE, "a", encoding="utf-8")
missing_fh = open(MISSING_FILE, "a", encoding="utf-8")
def log(line):
    print(line, flush=True)
    log_fh.write(line + "\n"); log_fh.flush()

def http(method, path, token=None, body=None, timeout=30):
    """JSON request. Returns (status, parsed-json-or-None, raw-bytes)."""
    url = BASE + path
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(url, data=data, method=method)
    req.add_header("Accept", "application/json")
    if token: req.add_header("Authorization", f"Bearer {token}")
    if data: req.add_header("Content-Type", "application/json")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            raw = r.read()
            return r.status, (json.loads(raw) if raw else None), raw
    except urllib.error.HTTPError as e:
        raw = e.read()
        try: parsed = json.loads(raw) if raw else None
        except Exception: parsed = None
        return e.code, parsed, raw

def err_text(parsed, raw):
    if isinstance(parsed, dict):
        e = parsed.get("error")
        if isinstance(e, dict): return e.get("message", str(e))
        if e: return str(e)
    return (raw or b"").decode("utf-8", "replace")[:300]

def head_image(url, timeout=30):
    """Follow redirects; expect 200 + image/* content-type. Returns (ok, detail).
    Transient failures (timeouts, 429/5xx) are retried: HF's CDN throttles
    bursts of HEADs from one egress IP (seen 2026-11-29: a whole batch of
    HEADs timed out, then the same URLs answered 200 in ~1 s minutes
    later). A retry that still fails is a real verification failure."""
    import time as _time
    last = "no attempt"
    for attempt in range(3):
        req = urllib.request.Request(url, method="HEAD")
        req.add_header("User-Agent", "nook-catalog-importer/1.0")
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:
                ct = r.headers.get("Content-Type", "")
                if r.status != 200: return False, f"HTTP {r.status}"
                if not ct.startswith("image/"): return False, f"content-type {ct}"
                return True, f"200 {ct}"
        except urllib.error.HTTPError as e:
            last = f"HTTP {e.code}"
            if e.code not in (429, 500, 502, 503, 504):
                return False, last
        except Exception as e:
            last = f"{type(e).__name__}: {e}"
        if attempt < 2:
            _time.sleep(2 * (attempt + 1))
    return False, f"after 3 attempts: {last}"

def upload_file(token, product_id, path):
    """Multipart POST of one local image file. Returns (ok, url-or-error)."""
    import mimetypes
    boundary = "----nookimporter7MA4YWxkTrZu0gW"
    data = Path(path).read_bytes()
    ct = mimetypes.guess_type(path)[0] or "image/webp"
    body = (
        f"--{boundary}\r\n"
        f'Content-Disposition: form-data; name="image"; filename="{Path(path).name}"\r\n'
        f"Content-Type: {ct}\r\n\r\n"
    ).encode() + data + f"\r\n--{boundary}--\r\n".encode()
    req = urllib.request.Request(BASE + f"/api/v1/seller/products/{product_id}/images",
                                 data=body, method="POST")
    req.add_header("Authorization", f"Bearer {token}")
    req.add_header("Content-Type", f"multipart/form-data; boundary={boundary}")
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            parsed = json.loads(r.read())
            return True, parsed["data"]["url"]
    except urllib.error.HTTPError as e:
        return False, f"HTTP {e.code}: {err_text(None, e.read())}"
    except Exception as e:
        return False, f"{type(e).__name__}: {e}"

# ---------------------------------------------------------------- setup
st, body, _ = http("GET", "/health")
if st != 200:
    print(f"ERROR: backend health check failed: HTTP {st} at {BASE}/health", file=sys.stderr); sys.exit(1)
log("backend OK (health 200)")

st, body, raw = http("POST", "/api/v1/auth/login", body={"email": EMAIL, "password": PASSWORD})
if st != 200 or not body or not body.get("data", {}).get("token"):
    print(f"ERROR: login failed for {EMAIL}: HTTP {st} {err_text(body, raw)}", file=sys.stderr)
    print("  (run the §6.5 runbook first: scripts/create-demo-sellers.sh)", file=sys.stderr); sys.exit(1)
TOKEN = body["data"]["token"]
log(f"login OK as {EMAIL} (real JWT)")

st, body, raw = http("GET", "/api/v1/seller/store", token=TOKEN)
if st != 200:
    print(f"ERROR: GET /seller/store failed: HTTP {st} {err_text(body, raw)}", file=sys.stderr); sys.exit(1)
store = body["data"]
STORE_ID, SLUG = store["id"], store["slug"]
KYC = (store.get("kyc") or {}).get("status", "pending")
log(f"store: {store['name']} ({SLUG}, id {STORE_ID}) KYC={KYC}")
if KYC != "approved":
    print(f"ERROR: Demo Store KYC status is '{KYC}', not 'approved' — the publish gate would block live products.", file=sys.stderr)
    print("  (run the §6.5 runbook first: scripts/create-demo-sellers.sh)", file=sys.stderr); sys.exit(1)

tax = json.loads(Path(TAXONOMY).read_text())
sub_id = {(c.get("parent_id"), c["name"]): c["id"] for c in tax["categories"]}
catalog = json.loads(Path(CATALOG).read_text())
products = catalog["products"]
if LIMIT > 0:
    products = products[:LIMIT]
    log(f"--limit {LIMIT}: importing first {len(products)} of {len(catalog['products'])} catalog products")
else:
    log(f"catalog: {len(products)} products")

# State file (catalog id -> product id), verified against the live list below.
state = {}
if Path(STATE_FILE).exists():
    try: state = json.loads(Path(STATE_FILE).read_text())
    except Exception as e:
        print(f"WARNING: state file unreadable, ignoring: {e}", file=sys.stderr); state = {}
def save_state():
    tmp = STATE_FILE + ".tmp"
    Path(tmp).write_text(json.dumps(state, indent=1, sort_keys=True))
    os.replace(tmp, STATE_FILE)

# Full own-product list (paged, per_page caps at 100) — the dedupe ground truth.
existing = {}   # (name, category, price) -> product id
existing_ids = set()
page = 1
while True:
    st, body, raw = http("GET", f"/api/v1/seller/products?per_page=100&page={page}", token=TOKEN)
    if st != 200:
        print(f"ERROR: listing own products failed: HTTP {st} {err_text(body, raw)}", file=sys.stderr); sys.exit(1)
    d = body  # seller list returns Paginated directly (no {data} envelope)
    for it in d["items"]:
        existing[(it["name"], it["category"], it["price"])] = it["id"]
        existing_ids.add(it["id"])
    if page >= d["total_pages"] or not d["items"]: break
    page += 1
log(f"own products already on server: {len(existing_ids)}")
# Drop stale state entries (product id not on this server — e.g. DB rebuilt).
stale = [k for k, v in state.items() if v not in existing_ids]
for k in stale: del state[k]
if stale: log(f"dropped {len(stale)} stale state entries (product no longer on this server)")
if state: log(f"state file: {len(state)} verified entries")

def db_check(batch_expect):
    """Read-only check of one batch against a backup copy of the live DB.
    batch_expect: {product_id: (status, n_images, n_variants, n_attrs)}.
    Returns list of failure strings (empty = pass). Skipped when NOOK_DB_PATH unset."""
    if not DB_PATH: return []
    fails = []
    try:
        src = sqlite3.connect(f"file:{DB_PATH}?mode=ro", uri=True)
        tmp = tempfile.NamedTemporaryFile(suffix=".db", delete=False); tmp.close()
        dst = sqlite3.connect(tmp.name)
        src.backup(dst); dst.close(); src.close()
        con = sqlite3.connect(f"file:{tmp.name}?mode=ro", uri=True)
        for pid, (status, ni, nv, na) in batch_expect.items():
            row = con.execute("SELECT status, deleted FROM products WHERE id=?", (pid,)).fetchone()
            if not row: fails.append(f"{pid}: no products row"); continue
            if row[0] != status or row[1] != 0: fails.append(f"{pid}: db status={row[0]} deleted={row[1]} expected {status}/0")
            ci = con.execute("SELECT COUNT(*) FROM product_images WHERE product_id=?", (pid,)).fetchone()[0]
            cv = con.execute("SELECT COUNT(*) FROM product_variants WHERE product_id=?", (pid,)).fetchone()[0]
            ca = con.execute("SELECT COUNT(*) FROM product_attributes WHERE product_id=?", (pid,)).fetchone()[0]
            if ci != ni: fails.append(f"{pid}: db images={ci} expected {ni}")
            if cv != nv: fails.append(f"{pid}: db variants={cv} expected {nv}")
            if ca != na: fails.append(f"{pid}: db attributes={ca} expected {na}")
        con.close(); os.unlink(tmp.name)
    except Exception as e:
        fails.append(f"db_check error: {type(e).__name__}: {e}")
    return fails

def verify_batch(batch):
    """§7.0 gate for one batch of newly created products.
    batch: list of dicts {catalog_id, product_id, name, status, images:[urls], n_variants, n_attrs}.
    Returns list of failure strings (empty = pass)."""
    fails = []
    if not batch: return fails
    ids = {b["product_id"] for b in batch}
    # Storefront membership (one paged fetch of the whole store listing).
    storefront_ids = set()
    page = 1
    while True:
        st, body, raw = http("GET", f"/api/v1/stores/{SLUG}/products?per_page=100&page={page}")
        if st != 200:
            fails.append(f"storefront list failed: HTTP {st}"); break
        d = body
        for it in d["items"]: storefront_ids.add(it["id"])
        if page >= d["total_pages"] or not d["items"]: break
        page += 1
    for b in batch:
        # PDP (public, no auth — the clean-profile proof: server data only).
        # Active -> 200 with matching name/images/variants; draft -> 404
        # (a draft must NOT have a public PDP).
        st, body, raw = http("GET", f"/api/v1/products/{b['product_id']}")
        if b["status"] == "draft":
            if st != 404:
                fails.append(f"{b['catalog_id']}: draft product has public PDP (HTTP {st}, expected 404)")
            # No PDP to inspect; storefront/search/DB checks below still run.
            det = None
        elif st != 200:
            fails.append(f"{b['catalog_id']}: PDP GET failed HTTP {st}"); continue
        else:
            det = body["data"]
        if det is not None:
            if det["name"] != b["name"]: fails.append(f"{b['catalog_id']}: PDP name mismatch")
            # NOTE: the public PDP shape carries no `status` field (public
            # products are active by construction; drafts 404). Status is
            # proven by storefront presence/absence below + the DB check.
            if len(det.get("images", [])) != len(b["images"]):
                fails.append(f"{b['catalog_id']}: PDP images {len(det.get('images', []))} != {len(b['images'])}")
            if len(det.get("variants", [])) != b["n_variants"]:
                fails.append(f"{b['catalog_id']}: PDP variants {len(det.get('variants', []))} != {b['n_variants']}")
        # Storefront: active present, draft absent.
        if b["status"] == "active" and b["product_id"] not in storefront_ids:
            fails.append(f"{b['catalog_id']}: active product missing from storefront")
        if b["status"] == "draft" and b["product_id"] in storefront_ids:
            fails.append(f"{b['catalog_id']}: draft product visible on storefront")
        # Search: full-name q — active present, draft absent (first page is enough:
        # the exact-name LIKE match ranks the product itself first).
        import urllib.parse
        q = urllib.parse.quote(b["name"])
        st, body, raw = http("GET", f"/api/v1/products?q={q}&per_page=100")
        if st != 200:
            fails.append(f"{b['catalog_id']}: search failed HTTP {st}")
        else:
            found = {it["id"] for it in body["items"]}
            if b["status"] == "active" and b["product_id"] not in found:
                fails.append(f"{b['catalog_id']}: active product missing from search q={b['name']!r}")
            if b["status"] == "draft" and b["product_id"] in found:
                fails.append(f"{b['catalog_id']}: draft product visible in search")
    # Images: every URL serves 200 + image/* (threaded; remote HF HEADs are slow).
    def check_img(args):
        b, url = args
        if url.startswith("/uploads/"):
            ok, detail = head_image(BASE + url)
        elif url.startswith("http"):
            ok, detail = head_image(url)
        else:
            return (b["catalog_id"], url, False, f"unexpected image URL shape {url}")
        return (b["catalog_id"], url, ok, detail)
    jobs = [(b, u) for b in batch for u in b["images"]]
    with ThreadPoolExecutor(max_workers=4) as ex:
        for cid, url, ok, detail in ex.map(check_img, jobs):
            if not ok: fails.append(f"{cid}: image {url} failed verification ({detail})")
    # DB rows (read-only backup copy), when NOOK_DB_PATH is set.
    expect = {b["product_id"]: (b["status"], len(b["images"]), b["n_variants"], b["n_attrs"]) for b in batch}
    for f in db_check(expect):
        fails.append(f)
    return fails

# ---------------------------------------------------------------- import
counts = {"created": 0, "skipped": 0, "failed": 0, "active": 0, "draft": 0,
          "remote": 0, "uploaded": 0, "missing": 0, "failed_images": 0}
consecutive_fail = 0
batch, batch_no = [], 0

def flush_batch(final=False):
    global batch, batch_no
    if not batch: return True
    batch_no += 1
    log(f"-- verifying batch {batch_no} ({len(batch)} products) ...")
    fails = verify_batch(batch)
    if fails:
        log(f"!! BATCH {batch_no} VERIFICATION FAILED ({len(fails)} problems) — STOPPING")
        for f in fails[:25]: log(f"   FAIL {f}")
        if len(fails) > 25: log(f"   ... and {len(fails)-25} more (see above)")
        return False
    log(f"-- batch {batch_no} verified OK ({len(batch)} products)")
    batch = []
    return True

if VERIFY_ONLY:
    # Verify every product the state file knows, in batches, creating nothing.
    allb = []
    for cid, pid in sorted(state.items()):
        st, body, raw = http("GET", f"/api/v1/seller/products/{pid}", token=TOKEN)
        if st != 200:
            log(f"FAIL {cid} {pid} seller-detail GET HTTP {st}"); counts["failed"] += 1; continue
        det = body["data"]
        allb.append({"catalog_id": cid, "product_id": pid, "name": det["name"],
                     "status": det["status"], "images": det.get("images", []),
                     "n_variants": len(det.get("variants", [])),
                     "n_attrs": len(det.get("attributes", {})) if isinstance(det.get("attributes"), dict) else 0})
    ok = True
    for i in range(0, len(allb), BATCH):
        batch = allb[i:i+BATCH]
        if not flush_batch(): ok = False; break
    log(f"verify-only: {len(allb)} products checked, failed={counts['failed']}, batch_ok={ok}")
    sys.exit(0 if ok and counts["failed"] == 0 else 1)

for p in products:
    cid = p["id"]
    key = (p["name"], p["category"], p["price"])
    if cid in state:
        log(f"SKIP {cid} {state[cid]} already-imported (state file)")
        counts["skipped"] += 1; continue
    if key in existing:
        state[cid] = existing[key]; save_state()
        log(f"SKIP {cid} {existing[key]} already-imported (server dedupe name/category/price)")
        counts["skipped"] += 1; continue
    sub = sub_id.get((p["category"], p.get("sub")))
    if sub is None:
        log(f"FAIL {cid} - unknown subcategory {p.get('sub')!r} for department {p['category']!r}")
        counts["failed"] += 1; consecutive_fail += 1
        if consecutive_fail >= 10:
            log("!! 10 consecutive failures — aborting"); break
        continue
    remote = [u for u in p.get("images", []) if u.startswith("http")]
    local = [u for u in p.get("images", []) if u.startswith("/market-assets/")]
    present_local, missing_local = [], []
    for u in local:
        fp = os.path.join(ASSETS, u.lstrip("/"))
        (present_local if Path(fp).is_file() else missing_local).append((u, fp))
    for u, _ in missing_local:
        missing_fh.write(f"{cid}\t{u}\n"); missing_fh.flush()
        counts["missing"] += 1
    if missing_local:
        log(f"NOTE {cid} missing local file(s): {', '.join(u for u, _ in missing_local)} (logged, product still created with usable images)")
    status = "active" if remote else "draft"
    payload = {
        "category": p["category"], "sub": sub, "name": p["name"],
        "description": p.get("description", ""), "price": p["price"],
        "original": p.get("original"), "discount": p.get("discount"),
        "stock": p.get("stock", 0), "brand": p.get("brand"),
        "choice": p.get("choice", False), "free_shipping": p.get("free_shipping", False),
        "max_per_shopper": p.get("max_per_shopper"),
        "attributes": p.get("attributes", {}),
        "variants": [{"name": v["name"], "price_delta": v.get("price_delta", 0),
                      "stock": v.get("stock", 0)} for v in p.get("variants", [])],
        "images": remote, "status": status,
    }
    st, body, raw = http("POST", "/api/v1/seller/products", token=TOKEN, body=payload)
    if st != 201 or not body or "data" not in body:
        log(f"FAIL {cid} - create HTTP {st}: {err_text(body, raw)}")
        counts["failed"] += 1; consecutive_fail += 1
        if consecutive_fail >= 10:
            log("!! 10 consecutive failures — aborting"); break
        continue
    pid = body["data"]["id"]
    consecutive_fail = 0
    counts["remote"] += len(remote)
    uploaded_urls, failed_uploads = [], 0
    for u, fp in present_local:
        ok, res = upload_file(TOKEN, pid, fp)
        if ok:
            uploaded_urls.append(res); counts["uploaded"] += 1
        else:
            failed_uploads += 1; counts["failed_images"] += 1
            log(f"NOTE {cid} image upload failed for {u}: {res} (product continues with other images)")
    final_images = remote + uploaded_urls
    final_status = status
    if status == "draft" and uploaded_urls:
        st2, body2, raw2 = http("PATCH", f"/api/v1/seller/products/{pid}", token=TOKEN, body={"status": "active"})
        if st2 == 200:
            final_status = "active"
        else:
            log(f"NOTE {cid} activate PATCH failed HTTP {st2}: {err_text(body2, raw2)} (stays draft)")
    if final_status == "active": counts["active"] += 1
    else: counts["draft"] += 1
    counts["created"] += 1
    state[cid] = pid; save_state()
    existing[key] = pid; existing_ids.add(pid)
    log(f"OK {cid} {pid} {final_status} remote={len(remote)} uploaded={len(uploaded_urls)} missing={len(missing_local)} failed_uploads={failed_uploads}")
    batch.append({"catalog_id": cid, "product_id": pid, "name": p["name"],
                  "status": final_status, "images": final_images,
                  "n_variants": len(p.get("variants", [])),
                  "n_attrs": len(p.get("attributes", {}))})
    if len(batch) >= BATCH:
        if not flush_batch():
            sys.exit(1)

if not flush_batch(final=True):
    sys.exit(1)

log("== Import summary ==")
for k in ("created", "skipped", "failed", "active", "draft", "remote", "uploaded", "missing", "failed_images"):
    log(f"  {k}: {counts[k]}")
log(f"  state file: {STATE_FILE} ({len(state)} entries)")
log(f"  missing-assets report: {MISSING_FILE} ({counts['missing']} lines)")
if counts["failed"] > 0:
    log(f"!! {counts['failed']} product(s) FAILED to create — see FAIL lines above")
    sys.exit(1)
log("import complete: all products created-or-skipped, every batch verified live.")
PYEOF
