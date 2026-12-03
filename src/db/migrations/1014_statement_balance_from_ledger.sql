-- R9-M4-F1: the seller's balance with Bhava (seller_balances and its ledger, 1009) is the one record of what a managed seller
-- owes. A settlement statement no longer works out a balance of its own from the month's sales, refunds, fees, shipping and
-- payouts and carries it to the next month (so a refund shortfall showed once there and once on the balance): its opening
-- and closing balances are the ledger's at the start and end of the month, and balance_movements lists each ledger row of
-- the month, so the closing balance is the opening balance plus those movements. The month's sales, refunds, fees,
-- shipping and payouts are still listed, as what happened that month.
ALTER TABLE settlement_statements ADD COLUMN balance_movements_paise bigint NOT NULL DEFAULT 0;
-- [{ id, kind, amountPaise, balanceAfterPaise, ref, orderNumber, at }]: the ledger rows of the month, in ledger order.
ALTER TABLE settlement_statements ADD COLUMN balance_movements jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(balance_movements) = 'array');

-- Statements made before this keep their figures: what moved their balance is the difference they show.
UPDATE settlement_statements SET balance_movements_paise = closing_balance_paise - opening_balance_paise;

DO $$
DECLARE
  name text;
BEGIN
  FOR name IN
    SELECT c.conname FROM pg_constraint c WHERE c.conrelid = 'settlement_statements'::regclass AND c.contype = 'c' AND pg_get_constraintdef(c.oid) LIKE '%closing_balance_paise = %'
  LOOP
    EXECUTE format('ALTER TABLE settlement_statements DROP CONSTRAINT %I', name);
  END LOOP;
END $$;
ALTER TABLE settlement_statements ADD CONSTRAINT settlement_statements_balance_check CHECK (closing_balance_paise = opening_balance_paise + balance_movements_paise);
