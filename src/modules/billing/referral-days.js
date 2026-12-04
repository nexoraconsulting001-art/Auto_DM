import { reportError } from '../../platform/log.js';
import { tenantId, withTenant } from '../../tenancy.js';
import { writeAudit } from '../audit/index.js';

/**
 * R7-MONEY-3b (PROVISIONAL, the coordinator's recommended option; the user confirms it): a credited seller referral (the
 * referred business paid AND connected an Instagram account the referrer never had, credit_referral_when_ready of
 * migration 999) is paid out to the referrer as free days of the plan they pay for.
 *
 *   days = credit / the plan's daily price, rounded down, at least 1. The daily price is the plan's list price for its
 *          cycle (plan_prices, before tax and any offer) over CYCLE_DAYS: 30 days for monthly, 365 for yearly.
 *
 * Why a local extension and not a moved Razorpay date: Razorpay cannot move the next charge of a running subscription (its
 * update takes a plan, a quantity and a start date only before the first charge; pause and resume work "now" only and
 * skip whole cycles) and the billing client has no such call. So the days are kept here, migration 1038:
 * subscriptions.free_days, and the plan is paid until current_period_end + free_days. Razorpay's charges keep their dates;
 * the days are used when the plan would otherwise stop: a subscription that ends keeps its plan that much longer
 * (syncPlan, fallBackEnded), and a renewal that fails starts its grace only after them (applyFailure, which the billing
 * reconcile also goes through). This is the reversible choice: nothing at Razorpay changes, so reverting it moves no money
 * and leaves no provider state to undo.
 *
 * Paid out once per referral (referral_free_days.referral_id is unique), by the renewals job, to a referrer who has a
 * current paid period (active, or cancelled but still paid ahead). One waiting (on Free, never paid, in grace or
 * suspended) is paid out once they have one. A credit of 0 owes nothing. Each payout is a row the owner sees in the
 * billing history (billing.plan referralDays).
 */
export const CYCLE_DAYS = Object.freeze({ monthly: 30, yearly: 365 });
const DAY = 86_400_000;

/** Free days for a credit at a plan's price for one cycle: rounded down, at least 1; 0 when nothing is owed or no price. */
export function freeDaysFor(creditPaise, pricePaise, cycle) {
  const credit = Number(creditPaise);
  const price = Number(pricePaise);
  const per = CYCLE_DAYS[cycle];
  if (!Number.isSafeInteger(credit) || credit <= 0 || !Number.isSafeInteger(price) || price <= 0 || !per) return 0;
  return Math.max(1, Math.floor((credit * per) / price));
}

/** When the plan is paid until: the end Razorpay's charges set, plus the free days not used yet. */
export function paidUntil(s) {
  if (!s?.current_period_end) return null;
  return new Date(+new Date(s.current_period_end) + Number(s.free_days ?? 0) * DAY);
}

/**
 * The payout, built on the billing service's own lock and clock. `locked(fn)` runs fn in one transaction under the current
 * business's billing lock, so a payout never races a charge or a plan change of the same business.
 */
export function createReferralDays({ db, platformDb, locked, at }) {
  /** Pays out every credited referral of the current business not paid out yet. -> the days added (0 when it must wait) */
  async function grant() {
    return locked(async (t) => {
      const [s] = await t.query('SELECT * FROM subscriptions WHERE tenant_id = $1 FOR UPDATE', [tenantId()]);
      if (!s || !['active', 'cancelled'].includes(s.status)) return 0;
      const until = paidUntil(s);
      if (!until || until <= at()) return 0;
      const [price] = await t.query('SELECT amount_paise FROM plan_prices WHERE plan_code = $1 AND cycle = $2', [s.plan, s.cycle]);
      if (!(Number(price?.amount_paise) > 0)) return 0;
      const waiting = await t.query(
        `SELECT r.id, r.reward_paise FROM seller_referrals r
         WHERE r.tenant_id = $1 AND r.state = 'credited' AND r.reward_paise > 0
           AND NOT EXISTS (SELECT 1 FROM referral_free_days d WHERE d.referral_id = r.id)
         ORDER BY r.id`,
        [tenantId()],
      );
      let added = 0;
      for (const r of waiting) {
        const days = freeDaysFor(r.reward_paise, price.amount_paise, s.cycle);
        if (!days) continue;
        const rows = await t.query(
          `INSERT INTO referral_free_days (tenant_id, referral_id, credit_paise, plan_code, cycle, price_paise, days, paid_until)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8::timestamptz) ON CONFLICT (referral_id) DO NOTHING RETURNING id`,
          [tenantId(), r.id, r.reward_paise, s.plan, s.cycle, price.amount_paise, days, new Date(+until + added * DAY).toISOString()],
        );
        if (!rows.length) continue;
        added += days;
        await writeAudit(t, { actor: 'billing', action: 'billing.referral_days', target: `subscription:${s.id}`, details: { referral: Number(r.id), creditPaise: Number(r.reward_paise), days } });
      }
      if (added) await t.query('UPDATE subscriptions SET free_days = free_days + $2, updated_at = now() WHERE id = $1', [s.id, added]);
      return added;
    });
  }

  /** Every referrer with a payout waiting and a paid period to add it to (a platform read across businesses). -> days added */
  async function grantAll(done = {}) {
    const rows = await platformDb.query(
      `SELECT DISTINCT r.tenant_id FROM seller_referrals r JOIN subscriptions s ON s.tenant_id = r.tenant_id
       WHERE r.state = 'credited' AND r.reward_paise > 0 AND s.status IN ('active', 'cancelled') AND s.current_period_end IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM referral_free_days d WHERE d.referral_id = r.id)
       ORDER BY r.tenant_id`,
    );
    let added = 0;
    for (const { tenant_id: business } of rows) {
      try {
        added += await withTenant(business, () => grant());
      } catch (err) {
        done.failed = (done.failed ?? 0) + 1;
        reportError(err, { msg: 'billing.referral_days_failed', tenantId: business });
      }
    }
    return added;
  }

  /** The billing history's referral payouts of the current business, newest first. */
  async function history(q = db) {
    const rows = await q.query('SELECT days, credit_paise, created_at FROM referral_free_days WHERE tenant_id = $1 ORDER BY id DESC LIMIT 100', [tenantId()]);
    return rows.map((r) => ({ days: Number(r.days), creditPaise: Number(r.credit_paise), grantedAt: new Date(r.created_at).toISOString() }));
  }

  return { grant, grantAll, history };
}
