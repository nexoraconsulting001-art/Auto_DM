-- R18-KEYS (provisional, 2026-12-05): the key a coupon's per-customer uses are counted under (coupon_redemptions.customer_key,
-- src/modules/coupons/rules.js) is a dedicated stored key, kept the same across DATA_KEY rotations: stored here encrypted
-- with the secrets envelope (SECRET_COLUMNS), so a rotation re-wraps it (secrets.rewrap). It is made the first time it is
-- needed, with the key those customer keys were made with until then, so every use already counted keeps counting.
-- Add-only: one table; no row is changed or removed.

-- One row. Platform only (the app role has no grant); read and made through db.platform (src/platform/stored-keys.js).
CREATE TABLE coupon_customer_keys (
  id         smallint PRIMARY KEY CHECK (id = 1),
  key_enc    text NOT NULL CHECK (key_enc ~ '^v[12][.]'),
  created_at timestamptz NOT NULL DEFAULT now()
);
