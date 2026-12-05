-- R18-KEYS2 (provisional, 2026-12-05): the key the weekly and monthly report emails' unsubscribe tokens are made with
-- (src/modules/reports/preferences.js) is a dedicated stored key, kept the same across DATA_KEY rotations: stored here
-- encrypted with the secrets envelope (SECRET_COLUMNS), so a rotation re-wraps it (secrets.rewrap). It is made, the first
-- time it is needed, with the key derived from DATA_KEY that made every token until then, so links already emailed keep
-- working. Add-only: one table; no row is changed or removed.

-- One row. Platform only (the app role has no grant); read and made through db.platform (src/platform/stored-keys.js).
CREATE TABLE report_token_keys (
  id         smallint PRIMARY KEY CHECK (id = 1),
  key_enc    text NOT NULL CHECK (key_enc ~ '^v[12][.]'),
  created_at timestamptz NOT NULL DEFAULT now()
);
