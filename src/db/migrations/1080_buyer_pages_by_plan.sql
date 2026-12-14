-- What buyers see on each plan (BUYER-PAGES-2026-12-14), as plan features the code reads, never plan names.
--
-- `product_page` is the in-Bhava product page (/p/<product> and /r/<page>/p/<product>) and the "View product" button that
-- opens it: Catalog (t2) and up. Below that a product's button opens its own web link (external_url), and a product with no
-- link shows no button; the owner console asks for the link.
--
-- `link_in_bio` joins Free and Automation (t1): the website promises them a free link-in-bio page, which is the creator page
-- (feature creator_page, every plan). Nothing gates the creator page or its product cards on link_in_bio; this keeps the
-- data honest. The shop page, landing pages and the lead form stay Catalog and up.

INSERT INTO plan_features (plan_code, feature, limit_value)
  SELECT p.code, 'product_page', NULL FROM plans p WHERE p.code IN ('t2', 't3', 't4', 't5')
  ON CONFLICT (plan_code, feature) DO UPDATE SET limit_value = NULL;

INSERT INTO plan_features (plan_code, feature, limit_value)
  SELECT p.code, 'link_in_bio', NULL FROM plans p WHERE p.code IN ('free', 't1')
  ON CONFLICT (plan_code, feature) DO UPDATE SET limit_value = NULL;
