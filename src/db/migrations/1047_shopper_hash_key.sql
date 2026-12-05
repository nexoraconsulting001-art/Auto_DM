-- R18-KEYS (provisional, 2026-12-05): the key shopper hashes are made with (phone, email, one-time code and push-token
-- hashes, the consent ledger's keys; src/modules/shoppers/keys.js) is a dedicated stored key, kept the same across DATA_KEY
-- rotations: stored here encrypted with the secrets envelope (SECRET_COLUMNS), so a rotation re-wraps it (secrets.rewrap).
-- It is made the first time it is needed, with the key those hashes were made with until then, so every stored hash keeps
-- matching. Add-only: one table; no row is changed or removed.

-- One row. Platform only (the app role has no grant); read and made through db.platform (src/platform/stored-keys.js).
CREATE TABLE shopper_hash_keys (
  id         smallint PRIMARY KEY CHECK (id = 1),
  key_enc    text NOT NULL CHECK (key_enc ~ '^v[12][.]'),
  created_at timestamptz NOT NULL DEFAULT now()
);
