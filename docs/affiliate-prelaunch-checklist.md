# Affiliate pre-launch checklist (Mushfiq branch)

Status before public launch. Payment sending and real commission
rates are CEO/Mahin decisions and are intentionally NOT set here.
Demo commission values are display-only and labeled Demo.

## Verified working (local tests, 2026-12-12)
- Link generation: unique NK-AF-XXXXXX codes, fields stored,
  collision retry, saved record returned.
- Tracking: 302 to product page, attribution + visitor cookies
  (30 days, SameSite=Lax, Secure behind HTTPS), no-store redirect
  so a cached 302 cannot skip click counting.
- Bot and duplicate (30s) clicks flagged, never counted, no cookie.
- Inactive/unknown link and deleted/unpublished product go home,
  count nothing.
- Order attribution from cookie; expires after the cookie window.
- Return/cancel auto-reverses commission; approval only after
  delivery + return window.
- Self-referral (own link, own purchase) stays allowed per CEO.
- KYC submit + admin review, masked NID/account, audit logged.
- Rate limits: link create, withdrawal, KYC, referral claim,
  API token create, partner stats (per-token + global), track cap.
- Audit log: withdrawal, KYC, admin changes, commission rules,
  API token create/revoke, referral claim, bot clicks.

## Decisions needed before launch (CEO + Mahin)
1. Real commission % (per category/product), replacing Demo values.
2. Minimum withdrawal amount (setting exists, value unset).
3. Payout method and schedule (needs external payment company).
4. Cookie/attribution window final value (30 days now).
5. Affiliate terms final policy text (structure page exists).

## Roadmap (bigger items, effort)
- Real payout rail (bKash/bank): external company, medium-large.
- Live dashboard walkthrough on mobile with demo account: small,
  needs CEO secure password card.
- Accessibility pass on affiliate pages (labels, focus, contrast):
  small-medium, needs live pages.
- Real-time earnings push / mobile app: large.
- Campaign bonus payouts once commission decided: small (structure
  already exists).
- Sub-affiliate commission once rate decided: small (structure
  already exists).
