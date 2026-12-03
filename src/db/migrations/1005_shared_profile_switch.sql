-- Shared shopper sign-in across stores (PRD 9.22) is behind the feature flag shoppers.shared_profile, off by default
-- (decided by the user, 2026-11-30). SHARED_PROFILE_FLAG in src/contracts/store-routes.js names it. Any row an operator
-- made before this is switched off, so every business starts with it off.
INSERT INTO feature_flags (key, description, enabled, percent)
VALUES ('shoppers.shared_profile', 'Shared shopper profile and sign-in across stores (PRD 9.22). Off: each store signs its shoppers in on its own.', false, 0)
ON CONFLICT (key) DO UPDATE SET enabled = false, percent = 0, description = EXCLUDED.description, updated_at = now();
DELETE FROM tenant_flags WHERE key = 'shoppers.shared_profile';

-- What proved the link (SHARED_PROOFS). Every link made before this migration is 'untrusted': it is never used, even with
-- the flag on, until the shopper proves the account again through the platform (Google, or the platform's own number).
ALTER TABLE shared_profile_links ADD COLUMN proof text;
UPDATE shared_profile_links SET proof = 'untrusted';
ALTER TABLE shared_profile_links ALTER COLUMN proof SET NOT NULL;
ALTER TABLE shared_profile_links ADD CONSTRAINT shared_profile_links_proof_check CHECK (proof IN ('store_code', 'google', 'platform_code', 'untrusted'));
