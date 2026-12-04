-- PROVISIONAL (R9-BILL decision 2, 2026-12-04, user to confirm): an unpaid monthly (or final) pass-through bill follows the
-- same path as an unpaid plan: grace for billing_settings.grace_days with a reminder a day, then the same reversible
-- suspension (the owner-locked pause of sends and tenants.status 'suspended', billing_suspended_from), lifted when the bill
-- is paid or Bhava's team resumes billing. Until this, an unpaid bill only told ops (billing.bill_unpaid).
--   grace_until       when the bill's grace ends; set once the bill can be paid (made at the provider). Null: not running.
--   suspended_at      when this bill's grace ran out and it suspended the business; it holds while the bill is open.
--   hold_released_at  Bhava's team resumed billing: this bill no longer suspends the business (it is still owed).
-- Add-only: existing bills keep every value; one still open gets its grace when the next sweep sees it.
ALTER TABLE billing_charges ADD COLUMN grace_until timestamptz;
ALTER TABLE billing_charges ADD COLUMN suspended_at timestamptz;
ALTER TABLE billing_charges ADD COLUMN hold_released_at timestamptz;
CREATE INDEX billing_charges_pass_through_open_idx ON billing_charges (tenant_id, id) WHERE kind = 'pass_through' AND status = 'open';
