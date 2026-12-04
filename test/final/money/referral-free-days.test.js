// R7-MONEY-3b (PROVISIONAL, coordinator's recommended option, user to confirm): a credited seller referral is paid out to the
// referrer as free days of their plan: credit / the plan's daily price (list price for the cycle over 30 or 365 days),
// rounded down, at least 1; once per referral; listed in the billing history. Razorpay cannot move a running
// subscription's charge date, so the days are a local extension of the paid period that the plan, the fall back to Free
// and the grace after a failed renewal all honour.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CYCLE_DAYS, freeDaysFor } from '../../../src/modules/billing/referral-days.js';
import { DAY, openBilling } from '../../p7/billing/support.js';

const REWARD = 50_000;

test('R7-MONEY-3b: free days = credit / daily price, rounded down, at least 1; nothing for no credit', () => {
  assert.deepEqual(CYCLE_DAYS, { monthly: 30, yearly: 365 });
  assert.equal(freeDaysFor(50_000, 59_900, 'monthly'), 25, 'Rs 500 at Rs 599 a month: 25.04 days, rounded down');
  assert.equal(freeDaysFor(50_000, 599_000, 'yearly'), 30, 'Rs 500 at Rs 5,990 a year: 30.47 days');
  assert.equal(freeDaysFor(100, 59_900, 'monthly'), 1, 'a tiny credit is still one day');
  assert.equal(freeDaysFor(0, 59_900, 'monthly'), 0);
  assert.equal(freeDaysFor(50_000, 0, 'monthly'), 0);
});

/** A referred business that pays for t1 and has an Instagram account of its own: credited by the rule of migration 999. */
async function creditedReferral(w, referrer) {
  const friend = await w.business({ state: '29' });
  await w.sql('INSERT INTO seller_referrals (tenant_id, referred_tenant_id) VALUES ($1, $2)', [referrer.tenant.id, friend.tenant.id]);
  await w.sql('INSERT INTO instagram_tenants (ig_user_id, tenant_id) VALUES ($1, $2)', [`IG-FRIEND-${friend.tenant.id}`, friend.tenant.id]);
  await friend.subscribe('t1');
  const [row] = await w.sql('SELECT * FROM seller_referrals WHERE referred_tenant_id = $1', [friend.tenant.id]);
  assert.deepEqual([row.state, Number(row.reward_paise)], ['credited', REWARD], 'the referral is credited');
  return row;
}
const priceOf = async (w, plan, cycle) => Number((await w.one('SELECT amount_paise FROM plan_prices WHERE plan_code = $1 AND cycle = $2', [plan, cycle])).amount_paise);

test('R7-MONEY-3b: a credited referral adds free days to the referrer’s paid period once, shown in the billing history', async (t) => {
  const w = await openBilling(t);
  await w.sql('UPDATE billing_settings SET referral_reward_paise = $1', [REWARD]);
  const ravi = await w.business({ state: '29' });
  await ravi.subscribe('t1');
  const before = await ravi.sub();
  const referral = await creditedReferral(w, ravi);
  const expected = freeDaysFor(REWARD, await priceOf(w, 't1', 'monthly'), 'monthly');
  assert.ok(expected >= 1);

  await w.billing.renewals();
  const after = await ravi.sub();
  assert.equal(after.free_days, expected);
  assert.equal(+new Date(after.current_period_end), +new Date(before.current_period_end), 'Razorpay’s period end is not rewritten');
  const [payout] = await w.sql('SELECT * FROM referral_free_days WHERE tenant_id = $1', [ravi.tenant.id]);
  assert.deepEqual([Number(payout.referral_id), Number(payout.credit_paise), payout.days, payout.plan_code, payout.cycle], [Number(referral.id), REWARD, expected, 't1', 'monthly']);
  assert.equal(+new Date(payout.paid_until), +new Date(before.current_period_end), 'added after the paid period');

  // Once per referral, however often the job (or the payout itself) runs.
  await w.billing.renewals();
  assert.equal(await ravi.in(() => w.billing.referralDays.grant()), 0);
  assert.equal((await ravi.sub()).free_days, expected);
  assert.equal((await w.sql('SELECT 1 FROM referral_free_days WHERE tenant_id = $1', [ravi.tenant.id])).length, 1);

  // The owner sees it in the billing history.
  const view = await ravi.api('GET', '/billing');
  assert.equal(view.status, 200, view.text);
  assert.equal(view.json.freeDays, expected);
  assert.equal(view.json.periodEnd, new Date(before.current_period_end).toISOString(), 'periodEnd stays Razorpay’s');
  assert.deepEqual(view.json.referralDays.map((r) => [r.days, r.creditPaise]), [[expected, REWARD]]);
});

test('R7-MONEY-3b: a referrer with no paid period waits; the days are added once they pay', async (t) => {
  const w = await openBilling(t);
  await w.sql('UPDATE billing_settings SET referral_reward_paise = $1', [REWARD]);
  const asha = await w.business({ state: '29' });
  await creditedReferral(w, asha);
  await w.billing.renewals();
  assert.equal((await w.sql('SELECT 1 FROM referral_free_days WHERE tenant_id = $1', [asha.tenant.id])).length, 0, 'on Free: nothing to add the days to');
  assert.deepEqual((await asha.api('GET', '/billing')).json.referralDays, []);

  await asha.subscribe('t2', 'yearly');
  await w.billing.renewals();
  assert.equal((await asha.sub()).free_days, freeDaysFor(REWARD, await priceOf(w, 't2', 'yearly'), 'yearly'), 'at the plan and cycle they pay for');
});

test('R7-MONEY-3b: an ended subscription keeps its plan through the free days, then falls back to Free and the days are used', async (t) => {
  const w = await openBilling(t);
  await w.sql('UPDATE billing_settings SET referral_reward_paise = $1', [REWARD]);
  const kiran = await w.business({ state: '29' });
  await kiran.subscribe('t1');
  await creditedReferral(w, kiran);
  await w.billing.renewals();
  const days = (await kiran.sub()).free_days;
  assert.ok(days >= 1);

  await w.rzp.post('/subscriptions/cancel', { id: (await kiran.sub()).provider_subscription_id });
  await w.settle();
  assert.equal((await kiran.sub()).status, 'cancelled');
  // Razorpay's period ended yesterday: the free days still run.
  await w.sql(`UPDATE subscriptions SET current_period_start = now() - interval '31 days', current_period_end = now() - interval '1 day' WHERE tenant_id = $1`, [kiran.tenant.id]);
  await w.billing.renewals();
  assert.equal((await kiran.tenantRow()).plan, 't1', 'within the free days');
  // The free days ran out too.
  await w.sql(`UPDATE subscriptions SET current_period_end = now() - make_interval(days => $2 + 1) WHERE tenant_id = $1`, [kiran.tenant.id, days]);
  await w.billing.renewals();
  assert.equal((await kiran.tenantRow()).plan, 'free');
  assert.equal((await kiran.sub()).free_days, 0, 'used: a later subscription does not get them again');
});

test('R7-MONEY-3b: a failed renewal starts its grace after the free days', async (t) => {
  const w = await openBilling(t);
  await w.sql('UPDATE billing_settings SET referral_reward_paise = $1', [REWARD]);
  const mira = await w.business({ state: '29' });
  await mira.subscribe('t1');
  await creditedReferral(w, mira);
  await w.billing.renewals();
  const s = await mira.sub();
  assert.ok(s.free_days >= 1);

  await w.rzp.post('/clock', { advanceMs: 1000 });
  await w.rzp.post('/subscriptions/charge', { id: s.provider_subscription_id, outcome: 'failed' });
  await w.settle();
  const grace = await mira.sub();
  assert.equal(grace.status, 'grace');
  const graceDays = Number((await w.one('SELECT grace_days FROM billing_settings')).grace_days);
  assert.equal(+new Date(grace.grace_until), +new Date(s.current_period_end) + (s.free_days + graceDays) * DAY, 'paid period, then the free days, then grace');
});
