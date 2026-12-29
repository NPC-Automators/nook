# Nook production runbook (2026-12-29, P0–P2 hardening)

## Admin allowlist change (P1-6) — exact procedure
1. Edit `ADMIN_GOOGLE_EMAIL` (comma-separated) in `.live-env`
   (live runtime env file; never commit it, never quote values in chat).
2. `systemctl restart nook-backend`
3. Verify: `curl -s http://127.0.0.1:3001/health` →
   `"config":"ok"` and `"admin_allowlist":N` shows the new count.
4. Run `scripts/smoke-test.sh` — must print `SMOKE OK`.
5. The new admin signs in: admin portal → Continue with Google →
   6-digit code emailed to their own Gmail → enter code.
Never edit the allowlist without restart + verify. Removing an
email takes effect at restart; existing admin sessions still die
at their 12h cap / token_version bump.

## Break-glass admin access (P1-5)
Primary = Google (allowlisted, verified email) + email OTP to that
admin's own inbox. Resend exists (60s cooldown). Every OTP
verification is audit-logged (`admin_otp_verified user_id=…`) and
the alert hook tells Mahin (first per hour). There is deliberately
NO password admin and NO OTP-only login: either would weaken admin
auth to a single factor. If Google is down, admin waits; the shop
keeps selling. If mail/egress is down, `/health` shows
`config: degraded` with the failed names and Mahin is alerted
before he has to discover it.

## Incident playbook
- **Site down**: auto-restore ~4s (crash) / ~1–1.5 min (VM
  replacement). Mahin gets a message after restore with smoke
  result. He does nothing. If restore fails, he says "site down",
  agent restores manually + reports cause.
- **Login broken**: page shows plain reason; hook alerts Mahin
  (auth_error / config degraded, first per hour). Agent fixes
  config, restarts backend, smoke-tests, confirms.
- **OTP mail stuck**: same egress class; `/health` config check +
  smoke test detect it. Codes expire in 5 min; resend after 60s.
- **Payment stuck**: no real payment rail yet. Before launch:
  ledger exception queue + daily reconciliation + stuck >1h alert
  (COD board plan).
- **Unknown background task**: Mahin screenshots it; agent runs
  `scripts/what-is-running.sh` + checks active agents/crons/hooks
  and reports plainly within minutes. If code is changing
  unapproved, stop it first, report after.

## Background-work governance (P2-8)
Rule: every background task traces to a Mahin order or a named
standing job (watchdogs, backup, nokkhotro follow-up, down-alert
hook, weekly governance audit). Auto fix loops stay paused:
issue + proposal → Mahin approval → change. Weekly audit cron
reports ONLY unknowns; silence means everything traces.
Watchdogs at 15m = 288 runs/day > 200/day limit, so some runs
skip; instant restore does not depend on cron (systemd + hook).
30m would fit the limit — Mahin's call, he chose 15m 2026-12-29.

## Health / smoke
- `GET /health` → status, config ok|degraded, config_failed
  (names only), admin_allowlist count.
- `scripts/smoke-test.sh` → home, seller/affiliate/admin portals,
  health+config, OAuth start redirect, DB. Exit 0 = all pass.
  Hook runs it after every restore; watchdog logs it every run.
