# Affiliate UI/UX remaining items, 2026-12-12

Branch: mushfiq-affiliate-growth only (PR #2). Additive only, nothing
removed, self-referral stays, no external-company features, no
invented commission/minimum/payout decisions.

Added:
- Admin KYC review screen (affiliate/kyc-review) using PR #1 KYC API:
  pending/approved/rejected filter, masked NID and payout account,
  approve/reject with note (note required on reject), plain
  Bangla/English, banner that approval sends no money. Admin nav
  entry added in admin.js.
- Earnings CSV download button using GET
  /api/v1/affiliate/earnings/export with the stored JWT, blob
  download, busy state, Bangla/English toast on success/failure.
- Affiliate terms/rules page public/affiliate-terms.html linked from
  the join page, honest structure: invite-only pilot, demo rates are
  examples not promises, commission/payout/minimum undecided,
  attribution and reversal explained, self-purchase currently
  allowed. No invented policy promises.

Checks: node --check passed for admin-affiliate.js,
affiliate-links.js, affiliate.js (module), admin.js (module).
Rust tests not run: no cargo/rustc in this environment, and this
change is frontend/docs only. Live walkthrough still needs CEO demo
account secure card.
