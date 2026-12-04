-- R7-MONEY-4b (PROVISIONAL, coordinator's recommended option, user to confirm): a courier charge on a cash-on-delivery order
-- booked on Bhava's courier account (charge taken "from the payout") has no Route transfer to come off. It is now a debit
-- on the seller's running balance (M-4, migration 1009), kind cod_courier_charge, taken from the seller's later transfers
-- like any other debt; the shipping_uncollected reconciliation gap for that charge is closed when it posts.
--
-- Add-only: the kind list is widened (the old CHECK is replaced by one that allows every kind it allowed and one more; no
-- row changes) and one function is added.
ALTER TABLE seller_balance_entries DROP CONSTRAINT seller_balance_entries_kind_check;
ALTER TABLE seller_balance_entries ADD CONSTRAINT seller_balance_entries_kind_check
  CHECK (kind IN ('refund_shortfall', 'late_reversal', 'transfer_deduction', 'cod_courier_charge'));

-- Closes the current business's open shipping_uncollected gaps for one courier charge (the app login may only add gaps).
-- -> how many were closed
CREATE FUNCTION resolve_shipping_uncollected(p_ref text) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  business integer := current_tenant_id();
  n integer;
BEGIN
  IF business IS NULL THEN
    RAISE EXCEPTION 'resolve_shipping_uncollected needs a current business';
  END IF;
  UPDATE reconciliation_gaps SET status = 'resolved', resolved_at = now()
   WHERE tenant_id = business AND kind = 'settlement_missing' AND ref = p_ref AND status = 'open' AND details->>'reason' = 'shipping_uncollected';
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END $$;
REVOKE ALL ON FUNCTION resolve_shipping_uncollected(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION resolve_shipping_uncollected(text) TO bhava_app;
