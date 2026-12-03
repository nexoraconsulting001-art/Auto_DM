-- R10-PAY M2: a captured payment whose gateway fee Razorpay did not report is not a payment with a fee of 0. fee_unknown is
-- true while the fee is still to be read: fee_paise and fee_tax_paise are then 0 only as placeholders, no fee lines are on
-- the statement yet, and in managed mode the seller's Route transfer is held (transfer_paise 0, transfer_status 'none')
-- until the payment is read again with its fee; it is then the sale less that fee, never the gross. Ops are told when a
-- transfer is held for this.
ALTER TABLE payments ADD COLUMN fee_unknown boolean NOT NULL DEFAULT false;
-- A held transfer is re-read by the payments check: the open ones are few, and found by this.
CREATE INDEX payments_fee_unknown_idx ON payments (tenant_id, id) WHERE fee_unknown;
