# Affiliate additive fixes, 2026-12-12

Rule from CEO: remove nothing, keep every existing affiliate option.
Fixes are additive only. Self-referral stays as it is (CEO decision).
No external company collaboration: no payout gateway, no SMS provider,
no external KYC provider. Commission percent, minimum withdrawal amount
and payout method are CEO/Mahin decisions and are not invented here.

## Added in this change

- Affiliate KYC backend (migration 040): submit full name, NID, phone,
  payout method and account; stored for manual admin review; admin list
  and approve/reject with note; NID and account returned masked.
- KYC tab in Account now has a real form and status (not submitted,
  pending, approved, rejected with admin note), Bangla and English.
- Minimum withdrawal is now a configurable affiliate setting
  (`min_withdrawal_taka`, NULL until decided). Payments API reports the
  configured value and withdrawal creation enforces it when set.
- Earnings CSV export: GET /api/v1/affiliate/earnings/export, scoped to
  the caller's own commissions.

## Already present, verified in code (kept, not changed)

- Dashboard, products, links, earnings, payments, account sections.
- Click tracking with bot/duplicate flags, attribution settings
  (window, cookie days, last/first click), return period.
- Commission ledger with earn/approve/reject/reverse/payout once-only
  guards, auto-reverse on cancelled/returned orders, approval after
  delivery plus return period.
- Withdrawal validation: positive amount, own payment method only,
  one pending request, balance check in one transaction.
- Admin affiliate list/patch, settings, analytics, commission
  approve/reject, withdrawals, audit logs, commission rules.

## Blocked on decisions or external companies

- Commission rate and who funds it: CEO/Mahin decision.
- Minimum withdrawal amount: now configurable, value still to decide.
- Payout sending (bKash/Nagad/bank/gateway): external collaboration.
- SMS/OTP sending: external provider.
- External KYC verification service: not used; manual review instead.
