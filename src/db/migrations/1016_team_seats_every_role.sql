-- Staff seats (PRD 5.7, 5.11) count every seat-holding account, and the database holds the limit on every write that
-- takes a seat, not only on a new invitation (migration 945).
--
-- A seat is held by every seller account still on the team (owner, manager or staff) past the business's first owner,
-- and by every open invitation, whatever role it is for. A role change between seller roles neither takes nor frees one.
-- The count is the team module's 'team.seats' (src/modules/team/index.js), which the router's friendly check reads.
--
-- Held here, under the same per-business advisory lock as 945, so invitations, acceptances, role changes and any other
-- write (platform console, server scripts) take turns and each counts what the ones before it committed:
-- - team_invites: a new open invitation, or one opened again;
-- - users: a row that becomes a seller account still on the team (inserted as one, made one by a role change, or
--   brought back from removed). Taking someone off the team, or changing their role between seller roles, never waits
--   and is never refused, even over a limit lowered since.
-- Over the limit the write fails with check_violation 'plan.limit_reached', DETAIL 'staff.seats'.

-- One more seat is being taken in business p_tenant (an account when p_new_account, else an invitation): refuses when
-- the seats in use with it would be past the plan's. Takes the business's seat lock.
CREATE FUNCTION team_seat_taken(p_tenant integer, p_new_account boolean) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  allowed integer;
  accounts integer;
  invites integer;
BEGIN
  allowed := entitlement_limit(p_tenant, 'staff.seats');
  IF allowed IS NULL THEN
    RETURN;
  END IF;
  PERFORM pg_advisory_xact_lock(4242103, p_tenant);
  -- A fresh statement after the lock: it sees what the transaction before us committed. The row being written is not
  -- visible yet (BEFORE triggers), so it is added here.
  SELECT count(*) INTO accounts FROM users WHERE tenant_id = p_tenant AND role IN ('owner', 'manager', 'staff') AND removed_at IS NULL;
  SELECT count(*) INTO invites FROM team_invites WHERE tenant_id = p_tenant AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > now();
  IF p_new_account THEN
    accounts := accounts + 1;
  ELSE
    invites := invites + 1;
  END IF;
  IF GREATEST(accounts - 1, 0) + invites > allowed THEN
    RAISE EXCEPTION 'plan.limit_reached' USING ERRCODE = 'check_violation', DETAIL = 'staff.seats';
  END IF;
END $$;
REVOKE EXECUTE ON FUNCTION team_seat_taken(integer, boolean) FROM PUBLIC;

CREATE OR REPLACE FUNCTION team_invites_within_plan() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF NEW.accepted_at IS NOT NULL OR NEW.revoked_at IS NOT NULL OR NEW.expires_at <= now() THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.accepted_at IS NULL AND OLD.revoked_at IS NULL AND OLD.expires_at > now() THEN
    RETURN NEW;
  END IF;
  PERFORM team_seat_taken(NEW.tenant_id, false);
  RETURN NEW;
END $$;
DROP TRIGGER team_invites_within_plan ON team_invites;
CREATE TRIGGER team_invites_within_plan BEFORE INSERT OR UPDATE ON team_invites FOR EACH ROW EXECUTE FUNCTION team_invites_within_plan();

CREATE FUNCTION users_seats_within_plan() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF NEW.role NOT IN ('owner', 'manager', 'staff') OR NEW.removed_at IS NOT NULL THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.tenant_id = NEW.tenant_id AND OLD.role IN ('owner', 'manager', 'staff') AND OLD.removed_at IS NULL THEN
    RETURN NEW;
  END IF;
  PERFORM team_seat_taken(NEW.tenant_id, true);
  RETURN NEW;
END $$;
CREATE TRIGGER users_seats_within_plan BEFORE INSERT OR UPDATE OF tenant_id, role, removed_at ON users FOR EACH ROW EXECUTE FUNCTION users_seats_within_plan();
