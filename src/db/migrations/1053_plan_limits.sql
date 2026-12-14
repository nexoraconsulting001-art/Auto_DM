-- The plan limits of the approved pricing (2026-12-14), and what the owner's plan and billing screens offer. Nothing is
-- deleted: plans, add-ons and setup fees are referenced by tenants, subscriptions, subscription_items and plan_changes, and
-- a business already on a plan or holding an add-on keeps it working. Prices (plan_prices, addons.price_paise) are unchanged.
--
-- Free and Automation (t1) now have the product catalog with no product limit (`catalog`, limit NULL) and adding products
-- from a link, a CSV or Shopify (`catalog.import`). The shop page, landing pages, link in bio, the lead form and the rest of
-- Catalog (t2) stay there, so on Free and t1 a product's button opens the product's own link (pages/view.js productHref).
--
--   plan  automations  reel.products  dms.monthly
--   free  3            3              500
--   t1    10           5              10000
--   t2    no limit     20             25000
--   t3    no limit     20             50000
--
-- A downgrade keeps working on these numbers through migration 740: the automations above the new plan's limit are paused,
-- newest first, and resumed on the way back up. A page's linked products are kept; only saving it checks reel.products.

INSERT INTO plan_features (plan_code, feature, limit_value)
  SELECT p.code, f.feature, NULL FROM plans p, (VALUES ('catalog'), ('catalog.import')) AS f(feature)
  WHERE p.code IN ('free', 't1')
  ON CONFLICT (plan_code, feature) DO UPDATE SET limit_value = NULL;

UPDATE plan_features f SET limit_value = v.limit_value
  FROM (VALUES
    ('free', 'automations', 3), ('free', 'reel.products', 3), ('free', 'dms.monthly', 500),
    ('t1', 'automations', 10), ('t1', 'reel.products', 5), ('t1', 'dms.monthly', 10000),
    ('t2', 'automations', NULL), ('t2', 'reel.products', 20), ('t2', 'dms.monthly', 25000),
    ('t3', 'dms.monthly', 50000)
  ) AS v(plan_code, feature, limit_value)
  WHERE f.plan_code = v.plan_code AND f.feature = v.feature;

-- What the owner may choose. A plan or add-on that is not offered is left out of billing.catalog, unless it is the plan the
-- business is on; everything that already uses it (entitlements, renewals, invoices) reads it as before. The Platform
-- Console can offer one again with an UPDATE. The Android and iOS app plans (t4, t5), every add-on but extra DMs and an
-- extra team member, and the done-for-you setup fees are not offered.
ALTER TABLE plans ADD COLUMN offered boolean NOT NULL DEFAULT true;
UPDATE plans SET offered = false WHERE code IN ('t4', 't5');

ALTER TABLE addons ADD COLUMN offered boolean NOT NULL DEFAULT true;
UPDATE addons SET offered = (code IN ('dm_pack', 'extra_seat'));
