# Returns & Refunds — policy decisions awaiting owner confirmation

Created 2026-12-08 (design council D4, per `~/workspace/user/files/file_2.md` §7).
The public page (`/commerce.html?view=returns-policy`, `returnsPolicyPage` in
`public/market-assets/suite.js`) only states what Nook already publishes.
Everything below is **not** stated as policy on the page and needs an owner
decision before it can be.

## Already published — kept as-is on the page (do not change silently)

| Rule | Published value | Where it is already published |
|---|---|---|
| Buyer Protection, general issues | 15 days after delivery | `suite.js` protection box / order detail; `help.js` "product-issue"; `public/shipping.html` |
| Buyer Protection, non-receipt | 90 days | same as above |
| Refund timing / method | 3–20 working days to the original payment method, after approval | `suite.js` dispute resolution note; `help.js` "refund-when" / "refund-delay" |
| Free-returns exclusions | Formal clothing; hair (human hair wigs); accessories & luggage (shoes, bags & luggage); electronics (phones, laptops, tablets, projectors, 3D printers, earphones, smart watches, gaming consoles) | `help.js:312` "return-categories"; previous returns-policy page |
| Seller response clock | 5 days, then auto-escalation to Nook mediation; buyer may escalate any time; no money moves until mediation decides | dispute form + Disputes tab in `suite.js`; `help.js` |
| Full refund scope | Covers the goods total; shipping is not refunded. Counter-offer = partial refund | dispute counter-offer copy in `suite.js` |
| Return label / QR | None issued; instructions come through the dispute from the seller | `help.js` "return-label" |
| Return status | Updates when the seller confirms receipt of the package | `help.js` "return-dropped" |
| One dispute per order; items fixed at opening; no cancel button for a return request | As implemented | dispute form in `suite.js`; `help.js` "return-add-cancel" / "return-cancel" |
| Order cancellation | Buyer can cancel before shipping (placed/confirmed); after shipping only the seller can cancel; unshipped past ship-by date = auto-cancelled | order list/detail in `suite.js`; `help.js` "order-cancelled-why" |
| Payments | No real payment is taken yet, so no money moves | site-wide published copy |

## Unconfirmed — owner decision needed

1. **Who pays return shipping?** Not published anywhere. The page does not
   promise free return shipping (outside the exclusions table above, which
   only says where free returns do *not* apply) and does not charge the buyer
   either. Decide: buyer / seller / Nook, and whether it depends on fault
   (damaged/wrong vs change of mind).
2. **Pickup vs drop-off, and coverage.** No pickup service, drop-off point,
   courier, or geographic coverage is published. The page only says
   instructions come through the dispute. Decide the actual method and areas
   before promising either.
3. **Inspection / approval rules on receipt.** Nothing published about
   condition checks, packaging requirements, partial-refund deductions for
   used/damaged-on-return items, or how long inspection may take. The page
   only advises keeping item + packaging until resolution. Decide the rules
   and any inspection deadline.
4. **Item condition requirements.** No published "unused / original packaging /
   tags attached" rule. Decide per category if needed; do not publish until set.
5. **Non-returnable items (absolute).** Only free-returns exclusions are
   published. Decide whether any categories (e.g. hygiene, perishables,
   personalised goods) can never be returned, beyond that table.
6. **Category exceptions beyond the published table.** Any other category with
   a different window or rule (e.g. electronics warranty handling, formal
   clothing) is unpublished. Confirm the table is complete.
7. **Change-of-mind returns.** Published copy is built around damage /
   not-as-described / non-receipt. Whether a buyer may return simply because
   they changed their mind, and under what conditions, is not stated.
8. **Cancellation windows.** Current behaviour (cancel before shipping;
   auto-cancel after ship-by) is published, but there is no confirmed policy
   on: a grace period after placing, cancelling after seller confirmation
   fees, or what happens to coins/coupons used on a cancelled order.
9. **Refund timing confirmation.** 3–20 working days to the original method
   is the published figure, but it has never run against a real payment
   provider. Confirm it (and COD / wallet / bank variants, partial-refund
   timing, and when the clock starts — approval vs seller receipt) before
   payments go live.
10. **Exchange / replacement.** A "replacement" resolution label exists in the
    dispute UI, but no public exchange policy (eligibility, shipping, timing)
    is published. The page does not offer exchanges.
11. **Missing-item (partial parcel) handling.** Non-receipt of a whole order
    (90 days) is published; a parcel arriving with an item missing is not
    separately covered. Confirm it follows the 15-day general window.
12. **Return window start point.** Published copy says both "after delivery"
    and (old page) "after you confirm receipt". The page now uses "after
    delivery" to match the protection box/order detail. Confirm which event
    starts the 15-day clock in the backend.

## Notes

- The old page's AliExpress country table (Spain / South Korea / UK etc.) and
  "modelled on AliExpress's policy" intro were removed: they are not Nook
  policy for Bangladesh buyers and the brief requires neutral, confirmed copy.
  The 15/90-day windows themselves are unchanged.
- No "demo" wording, no invented numbers, no new colours/fonts: existing
  `.policy-body` / `.surface pad` / `.faq` / button styles only, EN+BN via
  `t("EN", "BN")`.
