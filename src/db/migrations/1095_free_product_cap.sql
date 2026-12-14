-- A quiet fair-use cap (2026-12-14): a Free business can hold at most billing_settings.free_product_cap products. The
-- website and the plan screens keep saying the catalog has no product limit (plan_features.catalog stays NULL); this is the
-- backstop against abuse, and a platform setting the Platform Console can change with an UPDATE. Automation (t1) and up are
-- never capped. Archived products count (the number is the rows a business holds); deleting one makes room.
--
-- The database holds it, as migration 740 holds the automations limit: the trigger counts under an advisory lock per
-- business, so two creates at the last place cannot both succeed. Whoever inserts a product (the catalog form, a link
-- saved from its draft, pasted links, a CSV, a Shopify store, a migration tool) goes through it. The refusal is
-- check_violation 'plan.limit_reached' with the detail 'catalog.products' and the number in the hint; the catalog and
-- imports modules answer it as 403 plan.limit_reached with the decided words (src/modules/catalog/product-cap.js).
-- Products a business already holds above the cap are kept; only a new one is refused.

ALTER TABLE billing_settings ADD COLUMN free_product_cap integer NOT NULL DEFAULT 1000 CHECK (free_product_cap BETWEEN 1 AND 10000000);

CREATE FUNCTION products_within_free_cap() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  allowed integer;
  held integer;
BEGIN
  IF (SELECT plan FROM tenants WHERE id = NEW.tenant_id) IS DISTINCT FROM 'free' THEN
    RETURN NEW;
  END IF;
  SELECT free_product_cap INTO allowed FROM billing_settings LIMIT 1;
  IF allowed IS NULL THEN
    RETURN NEW;
  END IF;
  PERFORM pg_advisory_xact_lock(4242105, NEW.tenant_id);
  SELECT count(*) INTO held FROM products WHERE tenant_id = NEW.tenant_id;
  IF held >= allowed THEN
    RAISE EXCEPTION 'plan.limit_reached' USING ERRCODE = 'check_violation', DETAIL = 'catalog.products', HINT = allowed::text;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER products_within_free_cap BEFORE INSERT ON products FOR EACH ROW EXECUTE FUNCTION products_within_free_cap();
