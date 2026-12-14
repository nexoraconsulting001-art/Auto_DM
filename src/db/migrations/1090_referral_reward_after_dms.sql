-- REFERRAL-50-DMS-2026-12-14: the referral's free DMs (migration 1070) are no longer given when the referred business
-- connects Instagram. The referrer is credited only once the referred business, having connected Instagram through the
-- referral, has sent its first so many real DMs (billing_settings.referral_dm_reward_after_dms, 50): the business is
-- using Bhava, not only signed up. Everything else of 1070 is kept: once per referral and per Instagram account (the
-- account is claimed when the reward is given), at most referral_dm_reward_monthly_cap a referrer a month counted in the
-- month the reward is given, self-referrals blocked and a reward of a referral blocked later voided, the reward kept past
-- either business's deletion, the draws, and deciding it never failing a connect or a send.
--
-- Real DMs are counted from outbound_jobs, the send path's own record: Instagram private replies and DMs whose job was
-- really sent (sent, or sent_fallback), never a test send (is_test: a tester, test mode or a dry run, whose jobs end as
-- would_send), never a test-purpose send, a public reply, a failure, a cancelled or expired job, or an outcome not known.
-- A job is one message: a retry of it, or the same job settled again, is still one row and one DM.
--
-- The moment is decided by the database when a job is recorded as sent (the outbound_jobs trigger below), in that same
-- transaction, under the referral row's lock: of two sends settled at once, the later one to take the lock sees the
-- other's job, so the threshold is always seen, and the referral is decided (and the reward given) once.
-- Add-only for data: a setting, two columns, a state, functions and a trigger. No reward is taken back.

-- The number of real DMs that earns the reward, a platform setting like the others of 1070.
ALTER TABLE billing_settings
  ADD COLUMN referral_dm_reward_after_dms integer NOT NULL DEFAULT 50 CHECK (referral_dm_reward_after_dms BETWEEN 1 AND 100000);

-- 'waiting': connected through the referral, nothing against it, and waiting for its DMs; decided when they reach the
-- setting (rewarded, or why not). The connect now only records the account and rules out what is known then (blocked,
-- instagram_used). connected_ig_user_id: the Instagram account of that connect, which the reward is given for.
-- active_at: when its real DMs reached the setting and the referral was decided (the Refer page's "active" stage).
ALTER TABLE seller_referrals DROP CONSTRAINT seller_referrals_connect_reward_check;
ALTER TABLE seller_referrals
  ADD CONSTRAINT seller_referrals_connect_reward_check
    CHECK (connect_reward IN ('', 'waiting', 'rewarded', 'blocked', 'instagram_used', 'off', 'monthly_cap', 'earlier', 'error')),
  ADD COLUMN connected_ig_user_id text CHECK (connected_ig_user_id IS NULL OR length(connected_ig_user_id) BETWEEN 1 AND 80),
  ADD COLUMN active_at timestamptz;

-- What 1070 decided before this migration. A rewarded referral keeps its reward, its account and the moment it was given.
UPDATE seller_referrals r SET connected_ig_user_id = d.ig_user_id, active_at = d.created_at
  FROM referral_dm_rewards d WHERE d.referral_id = r.id;
-- Connected and not rewarded for a reason the new rule decides later (the setting off, the month's cap, a failure): it
-- follows the new rule, rewarded when its DMs reach the setting (at its next DM sent). The account is the business's
-- first. Blocked, instagram_used and earlier (connected before the reward existed) stay as they are.
UPDATE seller_referrals r SET connect_reward = CASE WHEN r.state = 'blocked' THEN 'blocked' ELSE 'waiting' END,
       connected_ig_user_id = (SELECT m.ig_user_id FROM instagram_tenants m WHERE m.tenant_id = r.referred_tenant_id ORDER BY m.created_at, m.ig_user_id LIMIT 1)
 WHERE r.connect_reward IN ('off', 'monthly_cap', 'error')
   AND NOT EXISTS (SELECT 1 FROM referral_dm_rewards d WHERE d.referral_id = r.id);

-- The referred business p_tenant_id: when its referral waits (or its connect's decision failed) and its real DMs have
-- reached the setting, decides it, once (the row lock on the referral; a decided referral is no longer found), and gives
-- the reward when nothing stands against it. Returns the reward's id, or null. Called by the outbound_jobs trigger when a
-- DM is recorded as sent, and by the connect.
CREATE FUNCTION reward_referral_after_dms(p_tenant_id integer) RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  r seller_referrals%ROWTYPE;
  s billing_settings%ROWTYPE;
  sent integer;
  account text;
  outcome text;
  month_start date;
  given integer;
  first text;
  reward bigint;
BEGIN
  SELECT * INTO r FROM seller_referrals WHERE referred_tenant_id = p_tenant_id AND connect_reward IN ('waiting', 'error') FOR UPDATE;
  IF NOT FOUND THEN
    RETURN NULL; -- not referred, not connected yet, or decided
  END IF;
  SELECT * INTO s FROM billing_settings LIMIT 1;
  IF s.referral_dm_reward_after_dms IS NULL THEN
    RETURN NULL;
  END IF;
  -- Counted after the lock, in a statement of its own: every send settled before this one took the lock is seen.
  SELECT count(*) INTO sent FROM (
    SELECT 1 FROM outbound_jobs o
     WHERE o.tenant_id = p_tenant_id AND o.channel = 'instagram' AND o.kind IN ('private_reply', 'dm')
       AND o.status IN ('sent', 'sent_fallback') AND NOT o.is_test AND o.purpose <> 'test'
     LIMIT s.referral_dm_reward_after_dms
  ) x;
  IF sent < s.referral_dm_reward_after_dms THEN
    RETURN NULL;
  END IF;
  account := COALESCE(r.connected_ig_user_id,
                      (SELECT a.ig_user_id FROM ig_accounts a WHERE a.tenant_id = p_tenant_id ORDER BY a.created_at, a.ig_user_id LIMIT 1));
  month_start := date_trunc('month', now() AT TIME ZONE 'Asia/Kolkata')::date;
  IF r.state = 'blocked' THEN
    outcome := 'blocked';
  ELSIF account IS NULL
     OR EXISTS (SELECT 1 FROM instagram_tenants m WHERE m.ig_user_id = account AND m.tenant_id <> p_tenant_id)
     OR EXISTS (SELECT 1 FROM referral_rewarded_instagram f WHERE f.ig_user_id = account) THEN
    outcome := 'instagram_used';
  ELSIF NOT COALESCE(s.referral_dm_reward_on, false) THEN
    outcome := 'off';
  ELSE
    -- The referrer's rewards of this month (the month it is given in) are counted under a lock on the referrer, so two
    -- referred businesses reaching their DMs at once cannot both pass the cap.
    PERFORM pg_advisory_xact_lock(hashtext('referral_dm_rewards:' || r.tenant_id));
    SELECT count(*) INTO given FROM referral_dm_rewards WHERE tenant_id = r.tenant_id AND month = month_start;
    IF given >= s.referral_dm_reward_monthly_cap THEN
      outcome := 'monthly_cap';
    ELSE
      -- The account's one reward, claimed first.
      INSERT INTO referral_rewarded_instagram (ig_user_id) VALUES (account) ON CONFLICT DO NOTHING RETURNING ig_user_id INTO first;
      IF first IS NOT NULL THEN
        -- Usable from now (when it is given) until the end of the setting's months, counted from this month.
        INSERT INTO referral_dm_rewards (tenant_id, referral_id, referred_tenant_id, ig_user_id, dms, month, starts_at, ends_at)
          VALUES (r.tenant_id, r.id, p_tenant_id, account, s.referral_dm_reward_dms, month_start, now(),
                  (month_start + make_interval(months => s.referral_dm_reward_months))::timestamp AT TIME ZONE 'Asia/Kolkata')
          RETURNING id INTO reward;
      END IF;
      outcome := CASE WHEN reward IS NULL THEN 'instagram_used' ELSE 'rewarded' END;
    END IF;
  END IF;
  UPDATE seller_referrals SET connect_reward = outcome, active_at = now(), connected_ig_user_id = account WHERE id = r.id;
  RETURN reward;
END $$;
REVOKE ALL ON FUNCTION reward_referral_after_dms(integer) FROM PUBLIC;

-- The referred business p_tenant_id has just connected Instagram account p_ig_user_id (a token saved). Its first connect
-- (or the first after a failed one) records the account and decides what is known then: blocked, or an account another
-- business has had or that has earned a reward (instagram_used); otherwise the referral waits for its DMs. A business
-- that has already sent enough (its earlier connect failed) is decided at once. Returns the reward's id, or null.
CREATE OR REPLACE FUNCTION reward_referral_on_connect(p_tenant_id integer, p_ig_user_id text) RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  r seller_referrals%ROWTYPE;
  outcome text;
BEGIN
  SELECT * INTO r FROM seller_referrals WHERE referred_tenant_id = p_tenant_id AND (connected_at IS NULL OR connect_reward = 'error') FOR UPDATE;
  IF NOT FOUND THEN
    RETURN NULL; -- not referred, or its first connect has already been recorded
  END IF;
  IF r.state = 'blocked' THEN
    outcome := 'blocked';
  ELSIF EXISTS (SELECT 1 FROM instagram_tenants m WHERE m.ig_user_id = p_ig_user_id AND m.tenant_id <> p_tenant_id)
     OR EXISTS (SELECT 1 FROM referral_rewarded_instagram f WHERE f.ig_user_id = p_ig_user_id) THEN
    outcome := 'instagram_used';
  ELSE
    outcome := 'waiting';
  END IF;
  UPDATE seller_referrals SET connected_at = now(), connect_reward = outcome, connected_ig_user_id = p_ig_user_id WHERE id = r.id;
  IF outcome = 'waiting' THEN
    RETURN reward_referral_after_dms(p_tenant_id);
  END IF;
  RETURN NULL;
END $$;

-- As in 1070, a failure deciding the connect never fails it: undone on its own, a warning, and the referral marked
-- 'error' with the account, which the next connect, or the DMs reaching the setting, decides again.
CREATE OR REPLACE FUNCTION instagram_connect_completed() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  msg text;
BEGIN
  BEGIN
    PERFORM reward_referral_on_connect(NEW.tenant_id, NEW.ig_user_id);
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS msg = MESSAGE_TEXT;
    RAISE WARNING 'referral connect reward failed for business %: %', NEW.tenant_id, msg;
    BEGIN
      UPDATE seller_referrals SET connected_at = now(), connect_reward = 'error', connected_ig_user_id = COALESCE(connected_ig_user_id, NEW.ig_user_id)
       WHERE referred_tenant_id = NEW.tenant_id AND (connected_at IS NULL OR connect_reward = 'error');
    EXCEPTION WHEN OTHERS THEN
      GET STACKED DIAGNOSTICS msg = MESSAGE_TEXT;
      RAISE WARNING 'referral connect reward: the failure could not be recorded for business %: %', NEW.tenant_id, msg;
    END;
  END;
  RETURN NULL;
END $$;

-- A DM recorded as sent (the trigger's condition is what counts as a real DM, the same as the count above). Only a
-- business whose referral waits goes further; a failure deciding it never fails the send: it is undone on its own (the
-- account's claim with it), logged as a warning, and the referral still waits, so the next DM sent decides it again.
CREATE FUNCTION referral_dm_sent() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  msg text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM seller_referrals WHERE referred_tenant_id = NEW.tenant_id AND connect_reward IN ('waiting', 'error')) THEN
    RETURN NULL;
  END IF;
  BEGIN
    PERFORM reward_referral_after_dms(NEW.tenant_id);
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS msg = MESSAGE_TEXT;
    RAISE WARNING 'referral DM reward failed for business %: %', NEW.tenant_id, msg;
  END;
  RETURN NULL;
END $$;
CREATE TRIGGER outbound_jobs_referral_reward AFTER INSERT OR UPDATE OF status ON outbound_jobs FOR EACH ROW
  WHEN (NEW.status IN ('sent', 'sent_fallback') AND NOT NEW.is_test AND NEW.purpose <> 'test' AND NEW.channel = 'instagram'
        AND NEW.kind IN ('private_reply', 'dm'))
  EXECUTE FUNCTION referral_dm_sent();

-- A referral blocked after its reward was given takes the reward back (1070); one blocked while it waits is decided
-- then: blocked, never rewarded whatever it sends.
CREATE OR REPLACE FUNCTION referral_blocked_voids_reward() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  UPDATE referral_dm_rewards
     SET ends_at = LEAST(ends_at, GREATEST(starts_at, now())), voided_at = now(),
         void_reason = left('referral_blocked:' || COALESCE(NULLIF(NEW.block_reason, ''), 'blocked'), 80)
   WHERE referral_id = NEW.id AND voided_at IS NULL;
  UPDATE seller_referrals SET connect_reward = 'blocked' WHERE id = NEW.id AND connect_reward IN ('waiting', 'error');
  RETURN NULL;
END $$;
