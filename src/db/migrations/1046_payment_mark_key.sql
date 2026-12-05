-- R18-MARK (provisional, 2026-12-05): payment-method marks (741) are keyed with a dedicated mark key, made once by the
-- referrals module: 32 random bytes, stored here encrypted with the secrets envelope (SECRET_COLUMNS), so a DATA_KEY
-- rotation re-wraps it (secrets.rewrap) and every mark keeps matching across rotations. Add-only: one table, two columns
-- and one trigger; no row is changed or removed.

-- The mark key: one row. Platform only (the app role has no grant); read and made through db.platform.
CREATE TABLE payment_mark_keys (
  id         smallint PRIMARY KEY CHECK (id = 1),
  key_enc    text NOT NULL CHECK (key_enc ~ '^v[12][.]'),
  created_at timestamptz NOT NULL DEFAULT now()
);

-- keyed: the mark was made with the mark key. A row from before this migration is the older form (keyed false).
-- old_mark: the older form of the same payment method, passed in with a keyed mark so the transition can still match
-- it (below). It is never kept: the trigger takes it and clears it before the row is written.
ALTER TABLE seller_payment_marks
  ADD COLUMN keyed boolean NOT NULL DEFAULT false,
  ADD COLUMN old_mark text CHECK (old_mark IS NULL);

-- The transition: while the raw payment method is at hand (a keyed mark is being written with its older form), every
-- other business that holds the older form gets the keyed form too. The 741 trigger then compares keyed marks only, and
-- finds a business whose mark was written before this migration. Runs with its own rights, as the 741 trigger does:
-- the writer's fence keeps it to its own business.
CREATE FUNCTION payment_mark_old_form() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF NEW.old_mark IS NOT NULL THEN
    IF NEW.keyed THEN
      INSERT INTO seller_payment_marks (tenant_id, mark_hash, keyed)
        SELECT m.tenant_id, NEW.mark_hash, true FROM seller_payment_marks m
         WHERE m.mark_hash = NEW.old_mark AND NOT m.keyed AND m.tenant_id <> NEW.tenant_id
        ON CONFLICT DO NOTHING;
    END IF;
    NEW.old_mark := NULL;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER seller_payment_marks_old_form BEFORE INSERT ON seller_payment_marks FOR EACH ROW EXECUTE FUNCTION payment_mark_old_form();
