-- M-4: a managed payment's Route transfer pays off what the seller owes on its balance (1009) before the rest is sent.
-- balance_deducted_paise is set once, in the transaction that posts the transfer_deduction ledger row, before the
-- gateway is first asked for the transfer: NULL means not yet worked out, so a transfer asked again after a lost answer
-- is never cut twice. transfer_paise is then what the seller is sent. A transfer the debt took whole is 'withheld':
-- nothing is sent, and nothing is waited for.
ALTER TABLE payments ADD COLUMN balance_deducted_paise bigint CHECK (balance_deducted_paise IS NULL OR balance_deducted_paise >= 0);
ALTER TABLE payments DROP CONSTRAINT IF EXISTS payments_transfer_status_check;
ALTER TABLE payments ADD CONSTRAINT payments_transfer_status_check CHECK (transfer_status IN ('none', 'created', 'processed', 'settled', 'failed', 'reversed', 'withheld'));
-- Payments captured before this: never cut (a transfer whose answer was lost may already have been made in full).
UPDATE payments SET balance_deducted_paise = 0 WHERE mode = 'managed' AND status = 'captured';
