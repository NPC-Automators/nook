-- 052 auth OTP cumulative lockout (2026-12-18 scan, cross-cutting
-- OTP reset): a fresh Google login issued a brand-new code with a
-- fresh 5-attempt budget, so OTP guessing was unbounded across
-- re-logins and each login burned a mail-quota send. `attempts`
-- counts every claim (including the successful one), so it cannot
-- distinguish failures from successes; `failed_attempts` counts
-- only wrong codes and is what the cumulative lockout sums over a
-- rolling hour (routes::auth). Existing rows default to 0 — the
-- window is one hour, so no backfill matters.
ALTER TABLE admin_login_otps
    ADD COLUMN failed_attempts INTEGER NOT NULL DEFAULT 0;
