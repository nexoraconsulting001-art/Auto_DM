-- REFERRAL-AND-GUARDS (2026-12-14): free DMs for a referral. When a business that signed up through a seller's referral
-- link connects Instagram, the referrer gets extra DMs: a one-time credit of so many DMs in total, usable from the moment
-- it is given until the end of the next month (so a late-month referral isn't wasted). What is left of it at a month's end
-- carries into the next, then expires; it never gives more than its DMs in all. usage/meter.js adds what is left to the
-- DM allowance beside the "Extra DMs" packs (dm_pack), through referral_dm_reward_left() below.
-- Once per referred business, at its first Instagram connect, at most so many per referrer per calendar month (in India),
-- and never for an Instagram account any other business has had: the one-Free-plan-per-Instagram-account rule of
-- migration 741 (instagram_tenants) is what stops a reconnect or a second business with the same account from earning it
-- again. The money credit on the referred business's first paid plan (741, 999, 1038) is unchanged.
-- Add-only: settings with their defaults, two columns, one table, one function and one trigger. No existing row is
-- rewarded.

-- The defaults, each a platform setting. On; 10,000 DMs in total; usable in the month it lands in plus the next (2
-- months); 5 a referrer a month.
ALTER TABLE billing_settings
  ADD COLUMN referral_dm_reward_on          boolean NOT NULL DEFAULT true,
  ADD COLUMN referral_dm_reward_dms         integer NOT NULL DEFAULT 10000 CHECK (referral_dm_reward_dms BETWEEN 1 AND 1000000),
  ADD COLUMN referral_dm_reward_months      integer NOT NULL DEFAULT 2 CHECK (referral_dm_reward_months BETWEEN 1 AND 12),
  ADD COLUMN referral_dm_reward_monthly_cap integer NOT NULL DEFAULT 5 CHECK (referral_dm_reward_monthly_cap BETWEEN 0 AND 1000);

-- The referred business's first Instagram connect, and what it earned the referrer: '' not connected yet, rewarded, or why
-- not (blocked: a self-referral; instagram_used: another business has had the account; off: the setting was off;
-- monthly_cap: the referrer had had their rewards for the month; earlier: connected before this reward existed). Decided
-- once, at that first connect.
ALTER TABLE seller_referrals
  ADD COLUMN connected_at   timestamptz,
  ADD COLUMN connect_reward text NOT NULL DEFAULT '' CHECK (connect_reward IN ('', 'rewarded', 'blocked', 'instagram_used', 'off', 'monthly_cap', 'earlier')),
  ADD CONSTRAINT seller_referrals_connected_check CHECK ((connect_reward = '') = (connected_at IS NULL));

-- A referral whose business has already connected an account counts as connected, with no reward: only a connect from now
-- on can earn one.
UPDATE seller_referrals r SET connected_at = c.first_at, connect_reward = 'earlier'
  FROM (SELECT tenant_id, min(created_at) AS first_at FROM instagram_tenants GROUP BY tenant_id) c
 WHERE c.tenant_id = r.referred_tenant_id;

-- One row per reward. tenant_id is the referrer, who reads their own rows (the meter, referrals.get). Unique on the
-- referral, the referred business and the Instagram account: whatever runs it again, it is given once. month is the month
-- in India it was given in (the monthly cap). Its DMs may be used from starts_at until ends_at (the start of the month
-- after the last one covered), dms in all. notified_at: the referrer was told (the referrals module's job, ctx.notify).
CREATE TABLE referral_dm_rewards (
  id                 bigserial PRIMARY KEY,
  tenant_id          integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  referral_id        bigint NOT NULL UNIQUE REFERENCES seller_referrals(id) ON DELETE CASCADE,
  referred_tenant_id integer NOT NULL UNIQUE REFERENCES tenants(id) ON DELETE CASCADE,
  ig_user_id         text NOT NULL UNIQUE CHECK (length(ig_user_id) BETWEEN 1 AND 80),
  dms                integer NOT NULL CHECK (dms > 0),
  month              date NOT NULL CHECK (extract(day FROM month) = 1),
  starts_at          timestamptz NOT NULL,
  ends_at            timestamptz NOT NULL CHECK (ends_at > starts_at),
  notified_at        timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now(),
  CHECK (referred_tenant_id <> tenant_id)
);
CREATE INDEX referral_dm_rewards_tenant_idx ON referral_dm_rewards (tenant_id, month);
CREATE INDEX referral_dm_rewards_unnotified_idx ON referral_dm_rewards (id) WHERE notified_at IS NULL;
SELECT fence_tenant_table('referral_dm_rewards', 'SELECT');
-- Business code marks its own reward as told, and changes nothing else of it.
GRANT UPDATE (notified_at) ON referral_dm_rewards TO bhava_app;

-- The referred business p_tenant_id has just connected Instagram account p_ig_user_id (a token saved). Its first connect
-- decides the referral's reward, once (the row lock on the referral and connected_at); any later connect finds it decided.
-- Returns the reward's id, or null.
CREATE FUNCTION reward_referral_on_connect(p_tenant_id integer, p_ig_user_id text) RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  r seller_referrals%ROWTYPE;
  s billing_settings%ROWTYPE;
  outcome text;
  month_start date;
  given integer;
  reward bigint;
BEGIN
  SELECT * INTO r FROM seller_referrals WHERE referred_tenant_id = p_tenant_id AND connected_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN
    RETURN NULL; -- not referred, or its first connect has already decided
  END IF;
  SELECT * INTO s FROM billing_settings LIMIT 1;
  month_start := date_trunc('month', now() AT TIME ZONE 'Asia/Kolkata')::date;
  IF r.state = 'blocked' THEN
    outcome := 'blocked';
  ELSIF EXISTS (SELECT 1 FROM instagram_tenants m WHERE m.ig_user_id = p_ig_user_id AND m.tenant_id <> p_tenant_id)
     OR EXISTS (SELECT 1 FROM referral_dm_rewards d WHERE d.ig_user_id = p_ig_user_id) THEN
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
      INSERT INTO referral_dm_rewards (tenant_id, referral_id, referred_tenant_id, ig_user_id, dms, month, starts_at, ends_at)
        VALUES (r.tenant_id, r.id, p_tenant_id, p_ig_user_id, s.referral_dm_reward_dms, month_start, now(),
                (month_start + make_interval(months => s.referral_dm_reward_months))::timestamp AT TIME ZONE 'Asia/Kolkata')
        ON CONFLICT DO NOTHING RETURNING id INTO reward;
      outcome := CASE WHEN reward IS NULL THEN 'instagram_used' ELSE 'rewarded' END;
    END IF;
  END IF;
  UPDATE seller_referrals SET connected_at = now(), connect_reward = outcome WHERE id = r.id;
  RETURN reward;
END $$;
REVOKE ALL ON FUNCTION reward_referral_on_connect(integer, text) FROM PUBLIC;

-- What is left of the business's referral DMs at p_at: the DMs of every reward usable then, less what earlier months used
-- of them. A month's DMs over its plan and packs (usage_months: used - included - pack_units, as the usage module last
-- kept them; included null is no limit, so nothing over) are drawn first from the packs, which end with the month, then
-- from the rewards usable that month, the one ending first first. The current month's own use is not taken off here: the
-- meter counts it against the allowance this is part of. Runs as the caller, inside the business (both tables fenced).
CREATE FUNCTION referral_dm_reward_left(p_tenant_id integer, p_at timestamptz) RETURNS bigint
LANGUAGE plpgsql STABLE SET search_path = public, pg_temp AS $$
DECLARE
  cur   date := usage_month_of(p_at);
  ids   bigint[];
  lefts bigint[];
  firsts date[];
  ends  timestamptz[];
  n     integer;
  m     date;
  over  bigint;
  take  bigint;
  total bigint := 0;
  u     record;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM referral_dm_rewards WHERE tenant_id = p_tenant_id AND starts_at <= p_at
                 AND ends_at > cur::timestamp AT TIME ZONE 'Asia/Kolkata') THEN
    RETURN 0;
  END IF;
  -- Every reward the business has had, so what an earlier one took is not charged to a later one.
  SELECT array_agg(id ORDER BY ends_at, id), array_agg(dms::bigint ORDER BY ends_at, id), array_agg(month ORDER BY ends_at, id),
         array_agg(ends_at ORDER BY ends_at, id)
    INTO ids, lefts, firsts, ends
    FROM referral_dm_rewards WHERE tenant_id = p_tenant_id AND starts_at <= p_at;
  n := array_length(ids, 1);
  SELECT min(x) INTO m FROM unnest(firsts) x;
  WHILE m < cur LOOP
    SELECT used, included, pack_units INTO u FROM usage_months WHERE tenant_id = p_tenant_id AND meter = 'dms' AND month = m;
    over := CASE WHEN NOT FOUND OR u.included IS NULL THEN 0 ELSE GREATEST(0, u.used - u.included - u.pack_units) END;
    FOR i IN 1..n LOOP
      EXIT WHEN over <= 0;
      IF firsts[i] <= m AND ends[i] > m::timestamp AT TIME ZONE 'Asia/Kolkata' THEN
        take := LEAST(over, lefts[i]);
        lefts[i] := lefts[i] - take;
        over := over - take;
      END IF;
    END LOOP;
    m := (m + interval '1 month')::date;
  END LOOP;
  FOR i IN 1..n LOOP
    IF ends[i] > cur::timestamp AT TIME ZONE 'Asia/Kolkata' THEN
      total := total + lefts[i];
    END IF;
  END LOOP;
  RETURN total;
END $$;

-- An Instagram connect completes when its token is saved (ig-accounts saveConnection, from ig-connect's complete(), sets
-- connected_at): the reward is decided in that same transaction. A row only linked (no token yet), a token refresh and a
-- disconnect never set connected_at, so they never reach it.
CREATE FUNCTION instagram_connect_completed() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  PERFORM reward_referral_on_connect(NEW.tenant_id, NEW.ig_user_id);
  RETURN NULL;
END $$;
CREATE TRIGGER ig_accounts_connect_completed AFTER INSERT OR UPDATE OF connected_at ON ig_accounts FOR EACH ROW
  WHEN (NEW.access_token_enc <> '' AND NEW.status = 'active' AND NEW.connected_at IS NOT NULL)
  EXECUTE FUNCTION instagram_connect_completed();
