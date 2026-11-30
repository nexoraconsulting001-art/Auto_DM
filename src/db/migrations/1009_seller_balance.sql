-- M-4 (user decision 2026-11-30): a running balance per seller for money Bhava moves for it in managed mode (Bhava's
-- gateway account, Route transfers to the seller). A refund gives the shopper more than the reversal of the seller's
-- transfer brings back (the gateway fee, a courier charge already taken, a reversal capped at what is left): the
-- shortfall is a debit on the seller's balance, and the seller's later transfers are cut by what is owed before they are
-- paid out. Every movement is one ledger row in integer paise, unique per (kind, ref), so posting the same refund or
-- transfer again changes nothing. The ledger is append-only for the app, and the balance row changes only through
-- post_seller_balance, in the same statement as its ledger row, so the balance is always the sum of the ledger.
--
-- amount_paise is from the seller's side: negative is owed by the seller to Bhava, positive is in the seller's favour (a
-- debt paid off from a transfer, a reversal that arrived after the debt was written). A new source of debt (for example a
-- courier charge with nothing to take it from) is a new kind here and a call to post_seller_balance; nothing else changes.
CREATE TABLE seller_balances (
  tenant_id     integer PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  balance_paise bigint NOT NULL DEFAULT 0,
  updated_at    timestamptz NOT NULL DEFAULT now()
);
SELECT fence_tenant_table('seller_balances', 'SELECT');

CREATE TABLE seller_balance_entries (
  id                  bigserial PRIMARY KEY,
  tenant_id           integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  -- refund_shortfall: a refund's amount less what the reversal of the transfer brought back (debit).
  -- late_reversal: a reversal that arrived after its refund's shortfall was written (credit).
  -- transfer_deduction: owed money kept back from a later transfer to the seller (credit).
  kind                text NOT NULL CHECK (kind IN ('refund_shortfall', 'late_reversal', 'transfer_deduction')),
  amount_paise        bigint NOT NULL CHECK (amount_paise <> 0),
  -- What it came from: 'refund:3', 'payment:12'.
  ref                 text NOT NULL CHECK (length(ref) BETWEEN 1 AND 80),
  order_id            integer,
  payment_id          bigint,
  -- The balance just after this row: the ledger reads as a running balance.
  balance_after_paise bigint NOT NULL,
  details             jsonb NOT NULL DEFAULT '{}',
  actor               text NOT NULL DEFAULT 'system' CHECK (length(actor) BETWEEN 1 AND 80),
  created_at          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, kind, ref)
);
CREATE INDEX seller_balance_entries_list_idx ON seller_balance_entries (tenant_id, id DESC);
SELECT fence_tenant_table('seller_balance_entries', 'SELECT');

-- The current business's balance row, locked until the caller's transaction ends (made at zero the first time). Taken
-- after the order and payment locks, so it never waits in a cycle with them. -> the balance in paise
CREATE FUNCTION lock_seller_balance() RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  business integer := current_tenant_id();
  balance bigint;
BEGIN
  IF business IS NULL THEN
    RAISE EXCEPTION 'lock_seller_balance needs a current business';
  END IF;
  INSERT INTO seller_balances (tenant_id) VALUES (business) ON CONFLICT (tenant_id) DO NOTHING;
  SELECT balance_paise INTO balance FROM seller_balances WHERE tenant_id = business FOR UPDATE;
  RETURN balance;
END $$;
REVOKE ALL ON FUNCTION lock_seller_balance() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION lock_seller_balance() TO bhava_app;

-- One movement of the current business's balance: its ledger row and the balance, together. The same (kind, ref) again
-- moves nothing and answers the row already written, with created false. -> (entry_id, created, balance_after)
CREATE FUNCTION post_seller_balance(p_kind text, p_amount bigint, p_ref text, p_order integer, p_payment bigint, p_details jsonb, p_actor text)
RETURNS TABLE (entry_id bigint, created boolean, balance_after bigint) LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  business integer := current_tenant_id();
  before_paise bigint;
  entry bigint;
BEGIN
  IF business IS NULL THEN
    RAISE EXCEPTION 'post_seller_balance needs a current business';
  END IF;
  before_paise := lock_seller_balance();
  SELECT e.id INTO entry FROM seller_balance_entries e WHERE e.tenant_id = business AND e.kind = p_kind AND e.ref = p_ref;
  IF FOUND THEN
    RETURN QUERY SELECT entry, false, before_paise;
    RETURN;
  END IF;
  INSERT INTO seller_balance_entries (tenant_id, kind, amount_paise, ref, order_id, payment_id, balance_after_paise, details, actor)
  VALUES (business, p_kind, p_amount, p_ref, p_order, p_payment, before_paise + p_amount, COALESCE(p_details, '{}'::jsonb), COALESCE(NULLIF(p_actor, ''), 'system'))
  RETURNING id INTO entry;
  UPDATE seller_balances b SET balance_paise = before_paise + p_amount, updated_at = now() WHERE b.tenant_id = business;
  RETURN QUERY SELECT entry, true, before_paise + p_amount;
END $$;
REVOKE ALL ON FUNCTION post_seller_balance(text, bigint, text, integer, bigint, jsonb, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION post_seller_balance(text, bigint, text, integer, bigint, jsonb, text) TO bhava_app;
