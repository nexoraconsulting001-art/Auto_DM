-- The "Made with Bhava" badge by plan (BRANDING-BY-PLAN-2026-12-15). The owner's decision: Free pages all carry the badge, and
-- Automation (t1) carries it on what it is given free that is not part of its tier: its buyer pages (the link-in-bio page, its
-- reel pages, the store home and the reels list). The page plans, Catalog (t2), Store (t3) and the app plans (t4, t5), carry
-- no badge. The code reads the feature (entitlements can('badge.made_with'), views/buyer/made-with.js), never a plan name.
--
-- A business's own tenant_features row for badge.made_with still wins over its plan, as for every feature.

INSERT INTO plan_features (plan_code, feature, limit_value)
  SELECT p.code, 'badge.made_with', NULL FROM plans p WHERE p.code IN ('free', 't1')
  ON CONFLICT (plan_code, feature) DO UPDATE SET limit_value = NULL;

DELETE FROM plan_features WHERE feature = 'badge.made_with' AND plan_code NOT IN ('free', 't1');
