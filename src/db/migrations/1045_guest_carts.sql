-- P-28 (PRD 10.7): the shopper app's guest cart. A guest app session has no shopper, so the server cart of 401 (carts.shopper_id
-- NOT NULL) cannot hold its bag, and the bag must survive the COD code prompt. A guest cart is its own table, so the cart
-- reminders (which read carts) never see a guest, who has given no way to be reached.
--
-- Each guest cart is keyed by a random guest id made by the server, and belongs to one business and one guest install: the
-- token family of the guest's app session. Only a live session of that family reaches it; ending the family (sign-in, sign-out,
-- a reused refresh token) or 30 idle days (expires_at, moved on each write) ends it, and the app-api purge job deletes it.
-- It holds no price and no personal data: products, variants and quantities only. Add-only: two new tables.
CREATE TABLE guest_carts (
  id               bigserial PRIMARY KEY,
  tenant_id        integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  guest_id         uuid NOT NULL UNIQUE,
  family_id        bigint NOT NULL,
  expires_at       timestamptz NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, family_id) REFERENCES token_families(tenant_id, id) ON DELETE CASCADE
);
-- One cart per guest install.
CREATE UNIQUE INDEX guest_carts_family_idx ON guest_carts (tenant_id, family_id);
-- The purge job's scan, across businesses (through db.platform).
CREATE INDEX guest_carts_expiry_idx ON guest_carts (expires_at);
SELECT fence_tenant_table('guest_carts');

CREATE TABLE guest_cart_lines (
  id         bigserial PRIMARY KEY,
  tenant_id  integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  cart_id    bigint NOT NULL,
  product_id integer NOT NULL,
  variant_id integer,
  qty        integer NOT NULL CHECK (qty BETWEEN 1 AND 10),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, cart_id) REFERENCES guest_carts(tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, product_id) REFERENCES products(tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, variant_id) REFERENCES product_variants(tenant_id, id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX guest_cart_lines_item_idx ON guest_cart_lines (tenant_id, cart_id, product_id, COALESCE(variant_id, 0));
SELECT fence_tenant_table('guest_cart_lines');

-- At most 50 lines in a guest cart, whatever the code does.
CREATE FUNCTION guest_cart_lines_cap() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM 1 FROM guest_carts WHERE tenant_id = NEW.tenant_id AND id = NEW.cart_id FOR UPDATE;
  IF (SELECT count(*) FROM guest_cart_lines WHERE tenant_id = NEW.tenant_id AND cart_id = NEW.cart_id) >= 50 THEN
    RAISE EXCEPTION 'A cart holds at most 50 lines' USING ERRCODE = 'check_violation', CONSTRAINT = 'guest_cart_lines_cap';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER guest_cart_lines_cap BEFORE INSERT ON guest_cart_lines FOR EACH ROW EXECUTE FUNCTION guest_cart_lines_cap();
