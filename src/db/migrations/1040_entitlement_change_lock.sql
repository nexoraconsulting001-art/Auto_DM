-- R11-FIX-E1: a change to what a business may use waits for the writes that were allowed by what it may use now.
--
-- A service operator's write (and a seller approving an operator's draft) runs in one transaction with its entitlement
-- check (src/db/index.js requestTx): it takes this business's entitlement lock shared, reads the entitlement, writes,
-- records the change and commits. Every change to the business's entitlements takes the same lock exclusively, here, so:
--   - a lapse that commits first is seen by the write's check, which then refuses;
--   - a write that checked first commits before the lapse can, so nothing it did lands after the lapse.
-- Writes do not wait for each other (the lock is shared between them). On the built-in database every transaction runs
-- alone anyway; the lock is for Postgres, where they run at once.
--
-- What an entitlement reads (src/modules/entitlements/index.js): the business's own rows in tenant_features, and its plan
-- (tenants.plan) through plan_features. Add-only: two functions and two triggers; no row changes.
CREATE FUNCTION tenant_features_change_lock() RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_OP <> 'INSERT' THEN
    PERFORM pg_advisory_xact_lock(4242140, OLD.tenant_id);
  END IF;
  IF TG_OP <> 'DELETE' THEN
    PERFORM pg_advisory_xact_lock(4242140, NEW.tenant_id);
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER tenant_features_change_lock AFTER INSERT OR UPDATE OR DELETE ON tenant_features
  FOR EACH ROW EXECUTE FUNCTION tenant_features_change_lock();

CREATE FUNCTION tenant_plan_change_lock() RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(4242140, NEW.id);
  RETURN NULL;
END $$;
CREATE TRIGGER tenant_plan_change_lock AFTER UPDATE OF plan ON tenants
  FOR EACH ROW WHEN (OLD.plan IS DISTINCT FROM NEW.plan) EXECUTE FUNCTION tenant_plan_change_lock();
