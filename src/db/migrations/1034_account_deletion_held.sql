-- "Delete my account" for the only owner of a working business (user decision pending, provisional 2026-12-04): the
-- request is refused when asked, and one that falls due while the person is still the only owner (the other owner left
-- in the grace period, or two owners asked together) is not carried out and not marked completed. It stays 'requested',
-- is held with the reason and looked at again a day later; ops are told. Add-only: two columns, nothing rewritten.
ALTER TABLE account_deletion_requests ADD COLUMN held_at timestamptz;
ALTER TABLE account_deletion_requests ADD COLUMN held_reason text CHECK (held_reason IS NULL OR held_reason IN ('sole_owner'));
