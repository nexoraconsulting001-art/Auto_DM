-- R18-KEYS3 (provisional, 2026-12-05): long-lived codes and links that were keyed with SESSION_SECRET are keyed with a
-- dedicated stored key from now on, so a SESSION_SECRET change leaves them working: platform recovery codes, a shopper
-- app's store-review code, and lead opt-out links. The key is 32 random bytes, made once and stored here encrypted with
-- the secrets envelope (SECRET_COLUMNS), so a DATA_KEY rotation re-wraps it (secrets.rewrap) and it never changes.
-- Values made before this migration stay as they are and are still checked in their older form until they are made again
-- (`keyed` false); that form stops working when SESSION_SECRET changes (deploy/prod/runbooks/rotate-session-secret.md).
-- Add-only: one table and two columns; no row is changed or removed.

-- One row. Platform only (the app role has no grant); read and made through db.platform (src/platform/code-key.js).
CREATE TABLE code_keys (
  id         smallint PRIMARY KEY CHECK (id = 1),
  key_enc    text NOT NULL CHECK (key_enc ~ '^v[12][.]'),
  created_at timestamptz NOT NULL DEFAULT now()
);

-- keyed: the code's hash was made with the code key. A row from before this migration is the older form (false).
ALTER TABLE platform_recovery_codes ADD COLUMN keyed boolean NOT NULL DEFAULT false;
ALTER TABLE app_configs ADD COLUMN review_code_keyed boolean NOT NULL DEFAULT false;
