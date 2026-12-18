# Nook Market

Bangladesh e-commerce marketplace: buyer storefront, Seller Center,
Affiliate Center and Admin Dashboard. Node static/SEO/proxy server
(`server.mjs`, port 3000) in front of the Rust/Axum + SQLite backend
(`backend/`, port 3001). Live: https://nook.npcautomators.com
(admin: https://admin-nook.npcautomators.com,
affiliate: https://affiliate-nook.npcautomators.com).

Run locally: start the backend, then `npm start` and open
http://localhost:3000. `npm run check` syntax-checks the frontend JS.

Demo/test scripts under `scripts/` refuse live ports/DB paths by
default; use an isolated backend/DB or set `NOOK_ALLOW_LIVE=1`
explicitly. Backups: `backup-live.sh` (flock + sha256 + 0600).
