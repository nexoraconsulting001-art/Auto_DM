-- M-1 and M-2 (user decision 2026-11-30): what Bhava charges a business outside its subscription's renewals, each as its own
-- one-off provider bill (a Razorpay invoice the owner pays on Razorpay's hosted page).
--   item          an add-on, pack, service or setup, charged when it is bought; it is granted only once this is paid
--   pass_through  WhatsApp, AI and monthly-billed courier costs: one bill a month for every business with costs not yet
--                 billed, whatever its plan or cycle, and a final bill when its paid subscription ends
-- The row is written before the provider is asked, so a retry asks again with the same receipt (bhava-bill-<id>) and finds
-- the bill already made: never a second one. lines are the invoice lines priced when the bill was made, issued as Bhava's
-- invoice once the payment is captured (one invoice per payment id, as for renewals). The billing reconcile reads every open
-- bill back from the provider, so a payment whose webhook never came is still applied, and an unpaid purchase is ended.
CREATE TABLE billing_charges (
  id                  bigserial PRIMARY KEY,
  tenant_id           integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  kind                text NOT NULL CHECK (kind IN ('item', 'pass_through')),
  -- 'item:<subscription item id>', 'pt:<first pass-through row id>', 'pt-final:<first pass-through row id>'.
  charge_key          text NOT NULL CHECK (length(charge_key) BETWEEN 1 AND 120),
  item_id             bigint,
  status              text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'paid', 'cancelled')),
  amount_paise        bigint NOT NULL CHECK (amount_paise > 0),
  lines               jsonb NOT NULL CHECK (jsonb_typeof(lines) = 'array'),
  place_of_supply     text NOT NULL DEFAULT '' CHECK (length(place_of_supply) <= 2),
  -- The period an item's first charge pays for: its billed_through once paid. Null for a one-time purchase.
  period_end          timestamptz,
  -- An unpaid purchase ends here (the provider bill expires with it). Null: the bill stays open until paid.
  expires_at          timestamptz,
  provider_invoice_id text CHECK (provider_invoice_id IS NULL OR length(provider_invoice_id) BETWEEN 1 AND 80),
  provider_url        text NOT NULL DEFAULT '' CHECK (length(provider_url) <= 300),
  provider_payment_id text CHECK (provider_payment_id IS NULL OR length(provider_payment_id) BETWEEN 1 AND 80),
  invoice_id          bigint,
  created_at          timestamptz NOT NULL DEFAULT now(),
  paid_at             timestamptz,
  cancelled_at        timestamptz,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, charge_key),
  CHECK ((kind = 'item') = (item_id IS NOT NULL)),
  CHECK (status <> 'paid' OR (provider_payment_id IS NOT NULL AND paid_at IS NOT NULL)),
  FOREIGN KEY (tenant_id, item_id) REFERENCES subscription_items(tenant_id, id),
  FOREIGN KEY (tenant_id, invoice_id) REFERENCES bhava_invoices(tenant_id, id)
);
CREATE UNIQUE INDEX billing_charges_provider_idx ON billing_charges (provider_invoice_id) WHERE provider_invoice_id IS NOT NULL;
CREATE INDEX billing_charges_open_idx ON billing_charges (tenant_id, id) WHERE status = 'open';
SELECT fence_tenant_table('billing_charges', 'SELECT, INSERT, UPDATE');

-- The pass-through bill that carries a cost row. A row is claimed for a bill (queued_at and billing_charge_id set in the same
-- statement), so the usage job, which changes a row only while queued_at is empty, never changes what a bill asked for.
-- Rows queued_at with no billing_charge_id are the old way (an add-on on the next renewal) and are invoiced with it.
ALTER TABLE pass_through_charges ADD COLUMN billing_charge_id bigint;
ALTER TABLE pass_through_charges ADD CONSTRAINT pass_through_charges_bill_fk FOREIGN KEY (tenant_id, billing_charge_id) REFERENCES billing_charges(tenant_id, id);
CREATE INDEX pass_through_charges_unbilled_idx ON pass_through_charges (tenant_id, period) WHERE collected_by = 'invoice' AND invoice_id IS NULL AND queued_at IS NULL;
