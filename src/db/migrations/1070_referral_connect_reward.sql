-- REFERRAL-AND-GUARDS (2026-12-14): free DMs for a referral. When a business that signed up through a seller's referral
-- link connects Instagram, the referrer gets extra DMs: a one-time credit of so many DMs in total, usable from the moment
-- it is given until the end of the next month (so a late-month referral isn't wasted). What is left of it at a month's end
-- carries into the next, then expires; it never gives more than its DMs in all. usage/meter.js adds what is left to the
-- DM allowance beside the "Extra DMs" packs (dm_pack), through referral_dm_reward_left() below.
-- Once per referred business, at its first Instagram connect, at most so many per referrer per calendar month (in India),
-- and never for an Instagram account any other business has had: the one-Free-plan-per-Instagram-account rule of
-- migration 741 (instagram_tenants) is what stops a reconnect or a second business with the same account from earning it
-- again. The money credit on the referred business's first paid plan (741, 999, 1038) is unchanged.
-- What a month draws from a reward is written on the reward when the DMs are counted (referral_dm_reward_draws), from the
-- plan and packs the business had then, so a later plan change can never give used DMs back. A reward whose referral
-- turns out to be a self-referral later is taken back (voided). The fact that an Instagram account earned a reward is kept
-- apart (referral_rewarded_instagram) and outlives both businesses. Deciding the reward never fails the connect.
-- Add-only: settings with their defaults, two columns, four tables, functions and triggers. No existing row is rewarded.

-- The defaults, each a platform setting. On; 10,000 DMs in total; usable in the month it lands in plus the next (2
-- months); 5 a referrer a month.
ALTER TABLE billing_settings
  ADD COLUMN referral_dm_reward_on          boolean NOT NULL DEFAULT true,
  ADD COLUMN referral_dm_reward_dms         integer NOT NULL DEFAULT 10000 CHECK (referral_dm_reward_dms BETWEEN 1 AND 1000000),
  ADD COLUMN referral_dm_reward_months      integer NOT NULL DEFAULT 2 CHECK (referral_dm_reward_months BETWEEN 1 AND 12),
  ADD COLUMN referral_dm_reward_monthly_cap integer NOT NULL DEFAULT 5 CHECK (referral_dm_reward_monthly_cap BETWEEN 0 AND 1000);

-- The referred business's first Instagram connect, and what it earned the referrer: '' not connected yet, rewarded, or why
-- not (blocked: a self-referral; instagram_used: another business has had the account, or it has earned a reward before;
-- off: the setting was off; monthly_cap: the referrer had had their rewards for the month; earlier: connected before this
-- reward existed; error: deciding it failed, so the connect went ahead without it and the next connect decides it again).
-- Decided once, at that first connect (an error excepted).
ALTER TABLE seller_referrals
  ADD COLUMN connected_at   timestamptz,
  ADD COLUMN connect_reward text NOT NULL DEFAULT '' CHECK (connect_reward IN ('', 'rewarded', 'blocked', 'instagram_used', 'off', 'monthly_cap', 'earlier', 'error')),
  ADD CONSTRAINT seller_referrals_connected_check CHECK ((connect_reward = '') = (connected_at IS NULL));

-- A referral whose business has already connected an account counts as connected, with no reward: only a connect from now
-- on can earn one.
UPDATE seller_referrals r SET connected_at = c.first_at, connect_reward = 'earlier'
  FROM (SELECT tenant_id, min(created_at) AS first_at FROM instagram_tenants GROUP BY tenant_id) c
 WHERE c.tenant_id = r.referred_tenant_id;

-- One row per reward. tenant_id is the referrer, who reads their own rows (the meter, referrals.get). Unique on the
-- referral, the referred business and the Instagram account: whatever runs it again, it is given once. The referral and
-- the referred business are kept as null when they are deleted (the reward and what it drew stay); the referrer's own
-- deletion takes its rewards with it. month is the month in India it was given in (the monthly cap). Its DMs may be used
-- from starts_at until ends_at (the start of the month after the last one covered), dms in all. voided_at and void_reason:
-- taken back (its referral was blocked after it was given): ends_at is then the moment it was voided, so what it had left
-- is gone. notified_at: the referrer was told (the referrals module's job, ctx.notify).
CREATE TABLE referral_dm_rewards (
  id                 bigserial PRIMARY KEY,
  tenant_id          integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  referral_id        bigint UNIQUE REFERENCES seller_referrals(id) ON DELETE SET NULL,
  referred_tenant_id integer UNIQUE REFERENCES tenants(id) ON DELETE SET NULL,
  ig_user_id         text NOT NULL UNIQUE CHECK (length(ig_user_id) BETWEEN 1 AND 80),
  dms                integer NOT NULL CHECK (dms > 0),
  month              date NOT NULL CHECK (extract(day FROM month) = 1),
  starts_at          timestamptz NOT NULL,
  ends_at            timestamptz NOT NULL CHECK (ends_at >= starts_at),
  voided_at          timestamptz,
  void_reason        text NOT NULL DEFAULT '' CHECK (length(void_reason) <= 80),
  notified_at        timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now(),
  CHECK (referred_tenant_id <> tenant_id),
  CHECK ((voided_at IS NULL) = (void_reason = ''))
);
CREATE INDEX referral_dm_rewards_tenant_idx ON referral_dm_rewards (tenant_id, month);
CREATE INDEX referral_dm_rewards_unnotified_idx ON referral_dm_rewards (id) WHERE notified_at IS NULL AND voided_at IS NULL;
SELECT fence_tenant_table('referral_dm_rewards', 'SELECT');
-- Business code marks its own reward as told, and changes nothing else of it.
GRANT UPDATE (notified_at) ON referral_dm_rewards TO bhava_app;

-- Every Instagram account that has earned a reward, kept whatever happens to the businesses: an account earns one reward,
-- ever. Platform only (no tenant_id): written and read by reward_referral_on_connect alone.
CREATE TABLE referral_rewarded_instagram (
  ig_user_id  text PRIMARY KEY CHECK (length(ig_user_id) BETWEEN 1 AND 80),
  rewarded_at timestamptz NOT NULL DEFAULT now()
);

-- What each month drew from each reward, written when the DMs are counted (referral_dm_draw below), never recomputed: the
-- draws of a reward never add up to more than its DMs. Read by the business through referral_dm_reward_left.
CREATE TABLE referral_dm_reward_draws (
  reward_id bigint NOT NULL REFERENCES referral_dm_rewards(id) ON DELETE CASCADE,
  tenant_id integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  month     date NOT NULL CHECK (extract(day FROM month) = 1),
  used      bigint NOT NULL CHECK (used > 0),
  PRIMARY KEY (reward_id, month)
);
CREATE INDEX referral_dm_reward_draws_tenant_idx ON referral_dm_reward_draws (tenant_id, month);
SELECT fence_tenant_table('referral_dm_reward_draws', 'SELECT');

-- The referred business p_tenant_id has just connected Instagram account p_ig_user_id (a token saved). Its first connect
-- decides the referral's reward, once (the row lock on the referral and connected_at; a connect whose decision failed is
-- decided again); any later connect finds it decided. Returns the reward's id, or null.
CREATE FUNCTION reward_referral_on_connect(p_tenant_id integer, p_ig_user_id text) RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  r seller_referrals%ROWTYPE;
  s billing_settings%ROWTYPE;
  outcome text;
  month_start date;
  given integer;
  first text;
  reward bigint;
BEGIN
  SELECT * INTO r FROM seller_referrals WHERE referred_tenant_id = p_tenant_id AND (connected_at IS NULL OR connect_reward = 'error') FOR UPDATE;
  IF NOT FOUND THEN
    RETURN NULL; -- not referred, or its first connect has already decided
  END IF;
  SELECT * INTO s FROM billing_settings LIMIT 1;
  month_start := date_trunc('month', now() AT TIME ZONE 'Asia/Kolkata')::date;
  IF r.state = 'blocked' THEN
    outcome := 'blocked';
  ELSIF EXISTS (SELECT 1 FROM instagram_tenants m WHERE m.ig_user_id = p_ig_user_id AND m.tenant_id <> p_tenant_id)
     OR EXISTS (SELECT 1 FROM referral_rewarded_instagram f WHERE f.ig_user_id = p_ig_user_id) THEN
    outcome := 'instagram_used';
  ELSIF NOT COALESCE(s.referral_dm_reward_on, false) THEN
    outcome := 'off';
  ELSE
    -- The referrer's rewards are counted under a lock on the referrer, so two connects at once cannot both pass the cap.
    PERFORM pg_advisory_xact_lock(hashtext('referral_dm_rewards:' || r.tenant_id));
    SELECT count(*) INTO given FROM referral_dm_rewards WHERE tenant_id = r.tenant_id AND month = month_start;
    IF given >= s.referral_dm_reward_monthly_cap THEN
      outcome := 'monthly_cap';
    ELSE
      -- The account's one reward, claimed first: of two businesses connecting it at once, one claims it.
      INSERT INTO referral_rewarded_instagram (ig_user_id) VALUES (p_ig_user_id) ON CONFLICT DO NOTHING RETURNING ig_user_id INTO first;
      IF first IS NOT NULL THEN
        INSERT INTO referral_dm_rewards (tenant_id, referral_id, referred_tenant_id, ig_user_id, dms, month, starts_at, ends_at)
          VALUES (r.tenant_id, r.id, p_tenant_id, p_ig_user_id, s.referral_dm_reward_dms, month_start, now(),
                  (month_start + make_interval(months => s.referral_dm_reward_months))::timestamp AT TIME ZONE 'Asia/Kolkata')
          RETURNING id INTO reward;
      END IF;
      outcome := CASE WHEN reward IS NULL THEN 'instagram_used' ELSE 'rewarded' END;
    END IF;
  END IF;
  UPDATE seller_referrals SET connected_at = now(), connect_reward = outcome WHERE id = r.id;
  RETURN reward;
END $$;
REVOKE ALL ON FUNCTION reward_referral_on_connect(integer, text) FROM PUBLIC;

-- What is left of the business's referral DMs at p_at: the DMs of every reward usable then (given, not ended or voided),
-- less what the months before this one drew from it (referral_dm_reward_draws). The current month's own draws are not
-- taken off here: the meter counts the month's use against the allowance this is part of. Runs as the caller, inside the
-- business (both tables fenced).
CREATE FUNCTION referral_dm_reward_left(p_tenant_id integer, p_at timestamptz) RETURNS bigint
LANGUAGE sql STABLE SET search_path = public, pg_temp AS $$
  SELECT COALESCE(sum(GREATEST(0, r.dms - COALESCE((SELECT sum(d.used) FROM referral_dm_reward_draws d
                                                     WHERE d.reward_id = r.id AND d.month < usage_month_of(p_at)), 0))), 0)::bigint
    FROM referral_dm_rewards r
   WHERE r.tenant_id = p_tenant_id AND r.starts_at <= p_at AND r.ends_at > p_at
$$;

-- DMs counted (usage_events, after usage_events_count has added them to the month): what the month has now used over the
-- plan's DMs and the packs running, as the business has them at that moment, and not yet drawn, is drawn from the
-- rewards usable then, the one ending first first, never past what a reward has left. The meter allows the month exactly
-- the plan's DMs, the packs and what the rewards had left at its start, so the draws follow what it allowed. A month's
-- draws only ever grow: a later upgrade gives nothing back, a downgrade draws what the smaller plan leaves uncovered at the
-- next count. No limit on the plan draws nothing. The month row's lock (taken by usage_events_count) keeps two counts of
-- one business and month in turn.
CREATE FUNCTION referral_dm_draw() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  on_plan  boolean;
  lim      bigint;
  used_now bigint;
  packs    bigint;
  drawn    bigint;
  want     bigint;
  take     bigint;
  rw       record;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM referral_dm_rewards WHERE tenant_id = NEW.tenant_id AND starts_at <= NEW.occurred_at AND ends_at > NEW.occurred_at) THEN
    RETURN NULL;
  END IF;
  SELECT CASE WHEN o.feature IS NOT NULL THEN o.enabled ELSE f.feature IS NOT NULL END,
         CASE WHEN o.feature IS NOT NULL THEN o.limit_value ELSE f.limit_value END
    INTO on_plan, lim
    FROM tenants t
    LEFT JOIN plan_features f ON f.plan_code = t.plan AND f.feature = 'dms.monthly'
    LEFT JOIN tenant_features o ON o.tenant_id = t.id AND o.feature = 'dms.monthly'
   WHERE t.id = NEW.tenant_id;
  IF on_plan AND lim IS NULL THEN
    RETURN NULL; -- no limit: nothing is over the plan
  END IF;
  SELECT used INTO used_now FROM usage_months WHERE tenant_id = NEW.tenant_id AND meter = 'dms' AND month = NEW.month;
  SELECT COALESCE(sum(i.quantity::bigint * a.units), 0) INTO packs
    FROM subscription_items i JOIN addons a ON a.code = i.addon_code
   WHERE i.tenant_id = NEW.tenant_id AND a.kind = 'pack' AND a.meter = 'dms' AND i.granted_at IS NOT NULL AND i.starts_at <= NEW.occurred_at
     AND (i.ends_at IS NULL OR i.ends_at > NEW.month::timestamp AT TIME ZONE 'Asia/Kolkata');
  SELECT COALESCE(sum(d.used), 0) INTO drawn FROM referral_dm_reward_draws d WHERE d.tenant_id = NEW.tenant_id AND d.month = NEW.month;
  want := COALESCE(used_now, 0) - CASE WHEN on_plan THEN lim ELSE 0 END - packs - drawn;
  IF want <= 0 THEN
    RETURN NULL;
  END IF;
  FOR rw IN
    SELECT r.id, r.dms - COALESCE((SELECT sum(d.used) FROM referral_dm_reward_draws d WHERE d.reward_id = r.id), 0) AS left_dms
      FROM referral_dm_rewards r
     WHERE r.tenant_id = NEW.tenant_id AND r.starts_at <= NEW.occurred_at AND r.ends_at > NEW.occurred_at
     ORDER BY r.ends_at, r.id
  LOOP
    EXIT WHEN want <= 0;
    take := LEAST(want, rw.left_dms);
    IF take > 0 THEN
      INSERT INTO referral_dm_reward_draws (reward_id, tenant_id, month, used) VALUES (rw.id, NEW.tenant_id, NEW.month, take)
        ON CONFLICT (reward_id, month) DO UPDATE SET used = referral_dm_reward_draws.used + EXCLUDED.used;
      want := want - take;
    END IF;
  END LOOP;
  RETURN NULL;
END $$;
-- Named to run after usage_events_count (701): triggers of one event fire in name order.
CREATE TRIGGER usage_events_referral_draw AFTER INSERT ON usage_events FOR EACH ROW WHEN (NEW.meter = 'dms')
  EXECUTE FUNCTION referral_dm_draw();

-- A referral blocked after its reward was given (migration 741: the referrer connects the referred business's Instagram
-- account, or pays with its payment method) takes the reward back: it ends now, so what it had left is gone, and why is
-- kept on it. What it drew before stays drawn.
CREATE FUNCTION referral_blocked_voids_reward() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  UPDATE referral_dm_rewards
     SET ends_at = LEAST(ends_at, GREATEST(starts_at, now())), voided_at = now(),
         void_reason = left('referral_blocked:' || COALESCE(NULLIF(NEW.block_reason, ''), 'blocked'), 80)
   WHERE referral_id = NEW.id AND voided_at IS NULL;
  RETURN NULL;
END $$;
CREATE TRIGGER seller_referrals_blocked_voids_reward AFTER UPDATE OF state ON seller_referrals FOR EACH ROW
  WHEN (NEW.state = 'blocked' AND OLD.state IS DISTINCT FROM 'blocked')
  EXECUTE FUNCTION referral_blocked_voids_reward();

-- An Instagram connect completes when its token is saved (ig-accounts saveConnection, from ig-connect's complete(), sets
-- connected_at): the reward is decided in that same transaction. A row only linked (no token yet), a token refresh and a
-- disconnect never set connected_at, so they never reach it. A failure deciding it never fails the connect: it is undone
-- on its own, logged as a warning, and the referral marked 'error', which the next connect decides again.
CREATE FUNCTION instagram_connect_completed() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  msg text;
BEGIN
  BEGIN
    PERFORM reward_referral_on_connect(NEW.tenant_id, NEW.ig_user_id);
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS msg = MESSAGE_TEXT;
    RAISE WARNING 'referral connect reward failed for business %: %', NEW.tenant_id, msg;
    BEGIN
      UPDATE seller_referrals SET connected_at = now(), connect_reward = 'error'
       WHERE referred_tenant_id = NEW.tenant_id AND (connected_at IS NULL OR connect_reward = 'error');
    EXCEPTION WHEN OTHERS THEN
      GET STACKED DIAGNOSTICS msg = MESSAGE_TEXT;
      RAISE WARNING 'referral connect reward: the failure could not be recorded for business %: %', NEW.tenant_id, msg;
    END;
  END;
  RETURN NULL;
END $$;
CREATE TRIGGER ig_accounts_connect_completed AFTER INSERT OR UPDATE OF connected_at ON ig_accounts FOR EACH ROW
  WHEN (NEW.access_token_enc <> '' AND NEW.status = 'active' AND NEW.connected_at IS NOT NULL)
  EXECUTE FUNCTION instagram_connect_completed();
