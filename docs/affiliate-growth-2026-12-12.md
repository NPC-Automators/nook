# Affiliate growth options (2026-12-12, additive)

Stacked on PR #1 branch. Affiliate only, nothing removed,
self-referral stays, no external company.

Added:
- Migration 041: demo commission rates (labeled demo), referral
  code/referrals, campaigns, partner API tokens,
  referral_commission_percent setting (NULL until decided).
- GET /api/v1/affiliate/commission-tiers: demo rates per category,
  decided=false, demo labels EN/BN.
- GET /api/v1/affiliate/creatives: share text EN/BN and banner
  specs (1200x628, 1080x1080, 1080x1920) from product + own link,
  demo commission labeled.
- GET /api/v1/affiliate/referral, POST /affiliate/referral/claim.
- GET /api/v1/affiliate/campaigns,
  POST /api/v1/admin/affiliate-campaigns (bonus NULL until decided).
- POST/GET /api/v1/affiliate/api-tokens,
  DELETE /api/v1/affiliate/api-tokens/:id,
  GET /api/v1/affiliate/partner/stats (Bearer token, read-only).
- GET /api/v1/affiliate/help: help/terms structure, terms_decided
  false until CEO/Mahin policy decisions.
- Frontend Growth section + product cards show ডেমো কমিশন/Demo
  commission when no real rate exists.

Demo commission honesty: per-product commission is not decided yet.
Demo values (default 5, electronics 3, fashion 8, beauty 10, home 6,
grocery 2, health 7 percent) are display-only examples, labeled
ডেমো/Demo in UI, API and seed. They are never used by resolve_rate
or commission creation, so no real money is promised or created
from demo rates. CEO/Mahin replace them with real decisions later.

Still blocked: real commission %, minimum withdrawal value, payout
method/schedule (decisions); payout sending, SMS/OTP, external KYC
(external companies); Rust tests before merge (no toolchain here).
