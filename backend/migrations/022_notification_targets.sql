-- 022_notification_targets: rewrite dead notification target_urls
-- to real commerce.html destinations (Loop 11 P2). The old paths
-- (/seller/orders/<uuid>, /orders/<uuid>, /disputes/<uuid>,
-- /seller/disputes/<uuid>) match no page — the SPA lives at
-- /commerce.html?view=… — so tapping those notifications 404'd.
-- Buyer order targets keep their order id
-- (/commerce.html?view=order&id=<uuid>); seller order targets land
-- on the Seller Center Orders tab (the same target the working
-- "New order …" notifications already use); buyer dispute targets
-- land on Orders → Disputes; seller dispute targets land on the
-- seller Returns & disputes tab. Payout notifications (target_url
-- NULL) are untouched, as are the rows already pointing at
-- /commerce.html.
-- Live DB at authoring: 33 /seller/orders/ + 94 /orders/ +
-- 8 /disputes/ + 17 /seller/disputes/ = 152 rows rewritten.
UPDATE notifications
   SET target_url = '/commerce.html?view=seller&tab=orders'
 WHERE target_url LIKE '/seller/orders/%';
UPDATE notifications
   SET target_url = '/commerce.html?view=order&id=' || substr(target_url, 9)
 WHERE target_url LIKE '/orders/%';
UPDATE notifications
   SET target_url = '/commerce.html?view=orders&tab=disputes'
 WHERE target_url LIKE '/disputes/%';
UPDATE notifications
   SET target_url = '/commerce.html?view=seller&tab=returns&sub=disputes'
 WHERE target_url LIKE '/seller/disputes/%';
