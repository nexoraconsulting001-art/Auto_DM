-- An upgrade asked for now is charged first and granted only once paid (the M-1 principle, user decision 2026-11-30, applied
-- to plans). Until this, an upgrade moved the subscription to the dearer plan at once and left the charge to Razorpay, so a
-- business could use a higher plan for a period and move back before any charge for it was taken.
--   plan  the difference between the dearer plan and the current one for what is left of the paid period (prorated by
--         billing_settings.proration), on its own one-off bill. Once it is paid the subscription moves to plan_code now and
--         Razorpay is told to charge plan_code from the next cycle (provider_plan_id, at cycle_end), so nothing is charged
--         twice. A plan change asked for before it is paid ends the bill. period_end is the paid period it upgrades: a bill
--         paid after that period has moved on is not granted, and ops is told to refund it.
ALTER TABLE billing_charges DROP CONSTRAINT billing_charges_kind_check;
ALTER TABLE billing_charges ADD CONSTRAINT billing_charges_kind_check CHECK (kind IN ('item', 'pass_through', 'plan'));
ALTER TABLE billing_charges ADD COLUMN plan_code text CHECK (plan_code IS NULL OR length(plan_code) BETWEEN 1 AND 40);
ALTER TABLE billing_charges ADD COLUMN plan_cycle text CHECK (plan_cycle IS NULL OR plan_cycle IN ('monthly', 'yearly'));
ALTER TABLE billing_charges ADD COLUMN provider_plan_id text CHECK (provider_plan_id IS NULL OR length(provider_plan_id) BETWEEN 1 AND 80);
ALTER TABLE billing_charges ADD CONSTRAINT billing_charges_plan_check
  CHECK ((kind = 'plan') = (plan_code IS NOT NULL AND plan_cycle IS NOT NULL AND provider_plan_id IS NOT NULL AND period_end IS NOT NULL));
-- One upgrade waiting for its payment at a time.
CREATE UNIQUE INDEX billing_charges_one_open_plan_idx ON billing_charges (tenant_id) WHERE kind = 'plan' AND status = 'open';
