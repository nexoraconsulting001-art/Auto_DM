-- M-1 (user decision 2026-11-30): an add-on, pack, service or setup is granted only once its purchase charge is paid.
-- granted_at is when it was granted; empty while its bill (billing_charges, kind 'item') waits to be paid. Nothing reads a
-- line as running, as a feature, a seat or DM pack units until it is set. Lines bought before this were granted when bought.
ALTER TABLE subscription_items ADD COLUMN granted_at timestamptz DEFAULT now();
UPDATE subscription_items SET granted_at = starts_at;
