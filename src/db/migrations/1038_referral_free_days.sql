-- R7-MONEY-3b (PROVISIONAL, coordinator's recommended option, user to confirm): a credited seller referral is paid out to
-- the referrer as free days of their plan. days = the credit / the plan's daily price (its list price for the cycle / 30
-- days monthly, / 365 yearly), rounded down, at least 1. Razorpay cannot move the next charge of a running subscription,
-- so the days are a local extension of the paid period: the plan runs free_days past current_period_end (the end
-- Razorpay's charges set). The charge dates do not move; the days are used when the plan would otherwise stop (the
-- subscription ends, or a renewal fails: grace starts after them). Add-only: a column and a table, no data rewritten.

-- Free days not used yet. The plan is paid until current_period_end + free_days.
ALTER TABLE subscriptions ADD COLUMN free_days integer NOT NULL DEFAULT 0 CHECK (free_days >= 0);

-- One row per referral paid out (UNIQUE referral_id: once, whatever runs it again). tenant_id is the referrer.
CREATE TABLE referral_free_days (
  id           bigserial PRIMARY KEY,
  tenant_id    integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  referral_id  bigint NOT NULL UNIQUE REFERENCES seller_referrals(id) ON DELETE CASCADE,
  credit_paise bigint NOT NULL CHECK (credit_paise > 0),
  -- The plan and price the days were worked out with.
  plan_code    text NOT NULL REFERENCES plans(code),
  cycle        text NOT NULL CHECK (cycle IN ('monthly', 'yearly')),
  price_paise  bigint NOT NULL CHECK (price_paise > 0),
  days         integer NOT NULL CHECK (days >= 1),
  -- Paid until, just before these days were added.
  paid_until   timestamptz NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX referral_free_days_tenant_idx ON referral_free_days (tenant_id, id DESC);
SELECT fence_tenant_table('referral_free_days', 'SELECT, INSERT');
