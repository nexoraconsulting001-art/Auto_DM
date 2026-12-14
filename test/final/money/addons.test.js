// money-4: an add-on removed before it is charged is never charged, and its end is never pushed out.
// money-10: nothing is granted on a subscription that has not been paid, or that is ending; pending charges are dropped
// when the business schedules its move to Free.
// M-1 (user decision 2026-11-30): a purchase is charged when bought, on its own provider bill, and granted once paid. "Not yet
// charged" is now an open bill rather than an add-on queued on the subscription: the money-4 and money-10 tests remove or end
// a purchase before it is paid and assert its bill can no longer be paid and nothing is charged; the r6-money tests buy and
// pay first. What each asserts about ends, audits and charges is unchanged.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { item, openBilling } from '../../p7/billing/support.js';

const lastLines = async (shop) => {
  const invoices = await shop.invoices();
  return shop.lines(invoices.at(-1).id);
};
const providerAddons = async (w, shop) => {
  const s = await shop.sub();
  return (await w.rzp.get('/state')).addons.filter((a) => a.subscription_id === s.provider_subscription_id);
};
/** The provider's one-off bills that can still be paid. */
const payableBills = async (w) => (await w.rzp.get('/state')).bills.filter((b) => b.status === 'issued');

test('money-4: an add-on removed before its first charge is taken off the provider and not charged, and its end stays', async (t) => {
  const w = await openBilling(t);
  await w.offer({ addons: ['reel_management', 'setup_automation'] }); // not offered since 1053; this file is about billing them, not offering them
  const shop = await w.business({ state: '29' });
  await shop.subscribe('t1');
  const res = await shop.api('POST', '/billing/items', item('reel_management'));
  assert.equal(res.status, 201, res.text);
  assert.equal((await payableBills(w)).length, 1, 'its bill waits at the provider to be paid');

  assert.equal((await shop.api('DELETE', `/billing/items/${res.json.item.id}`)).status, 204);
  assert.equal((await payableBills(w)).length, 0, 'the pending provider bill is cancelled');
  assert.equal((await providerAddons(w, shop)).length, 0);
  const row = await w.one('SELECT * FROM subscription_items WHERE id = $1', [res.json.item.id]);
  assert.ok(row.provider_item_id === null || row.provider_item_id.startsWith('free:'), 'nothing is left to charge for it');
  const endedAt = new Date(row.ends_at);
  assert.ok(endedAt <= new Date());

  await w.sql(`UPDATE subscriptions SET current_period_end = now() + interval '1 hour' WHERE tenant_id = $1`, [shop.tenant.id]);
  assert.equal((await w.billing.renewals()).queued, 0, 'the removed item is never queued again');
  const out = await shop.charge();
  const lines = await lastLines(shop);
  assert.deepEqual(lines.map((l) => l.code), ['t1'], 'only the plan is invoiced');
  assert.equal(Number((await shop.invoices()).at(-1).total_paise), out.payment.amount, 'and only the plan was charged');
  const after = await w.one('SELECT ends_at FROM subscription_items WHERE id = $1', [res.json.item.id]);
  assert.equal(new Date(after.ends_at).getTime(), endedAt.getTime(), 'its end is not pushed out');
});

test('money-4: an add-on whose first queue answer was lost and that is then removed is never queued', async (t) => {
  const w = await openBilling(t);
  await w.offer({ addons: ['reel_management', 'setup_automation'] }); // not offered since 1053; this file is about billing them, not offering them
  const shop = await w.business({ state: '29' });
  await shop.subscribe('t1');
  await w.rzp.post('/faults', { kind: 'partial', then: 'timeout', times: 1, match: { method: 'POST', path: '/v1/invoices' } });
  const res = await shop.api('POST', '/billing/items', item('reel_management'));
  assert.equal(res.status, 409, res.text);
  const pending = await w.one('SELECT id FROM subscription_items WHERE tenant_id = $1', [shop.tenant.id]);
  assert.equal((await payableBills(w)).length, 1, 'the provider made the bill though its answer was lost');
  // The partial fault made the bill at the provider but lost the answer: the removal finds it by its receipt.
  assert.equal((await shop.api('DELETE', `/billing/items/${pending.id}`)).status, 204);
  await w.billing.renewals();
  assert.equal((await payableBills(w)).length, 0, 'nothing is left to charge');
  assert.equal((await providerAddons(w, shop)).length, 0);
  const out = await shop.charge();
  assert.deepEqual((await lastLines(shop)).map((l) => l.code), ['t1']);
  assert.equal(Number((await shop.invoices()).at(-1).total_paise), out.payment.amount);
});

test('money-10: nothing is bought on a plan whose first payment has not gone through', async (t) => {
  const w = await openBilling(t);
  await w.offer({ addons: ['reel_management', 'setup_automation'] }); // not offered since 1053; this file is about billing them, not offering them
  const shop = await w.business({ state: '29' });
  assert.equal((await shop.change('t1')).status, 200);
  // A one-time setup is open to every plan, so only the unpaid subscription stands in the way.
  const res = await shop.api('POST', '/billing/items', item('setup_automation'));
  assert.equal(res.status, 409, res.text);
  assert.equal(res.json.reason ?? res.json.details?.reason ?? 'needs_subscription', 'needs_subscription');
  assert.equal((await w.one('SELECT count(*)::int AS n FROM subscription_items WHERE tenant_id = $1', [shop.tenant.id])).n, 0);
  assert.equal((await providerAddons(w, shop)).length, 0);
});

test('money-10: a business moving to Free buys nothing more, and what it bought but has not paid for ends with no charge', async (t) => {
  const w = await openBilling(t);
  await w.offer({ addons: ['reel_management', 'setup_automation'] }); // not offered since 1053; this file is about billing them, not offering them
  const shop = await w.business({ state: '29' });
  await shop.subscribe('t1');
  const bought = await shop.api('POST', '/billing/items', item('reel_management'));
  assert.equal(bought.status, 201, bought.text);
  assert.equal((await shop.change('free')).status, 200);
  assert.equal((await w.one('SELECT next_plan FROM subscriptions WHERE tenant_id = $1', [shop.tenant.id])).next_plan, 'free');
  assert.equal((await payableBills(w)).length, 0, 'the pending bill is cancelled: the provider will never charge it');
  assert.equal((await providerAddons(w, shop)).length, 0);
  const row = await w.one('SELECT * FROM subscription_items WHERE id = $1', [bought.json.item.id]);
  assert.ok(row.ends_at && new Date(row.ends_at) <= new Date(), 'unpaid, so it ends now');
  const more = await shop.api('POST', '/billing/items', item('dm_pack'));
  assert.equal(more.status, 409, more.text);
});

// r6-money: "removed" is ends_at being set, never ends_at compared with now(). On Postgres now() is a transaction's start,
// which comes before it waits on the billing lock, so a concurrent removal saw the winner's ends_at as still ahead and
// removed the line again (two 204s). A paid line removed to its period end has ends_at ahead of now() for every caller, so
// it shows the same predicate without needing two connections.
test('r6-money: a paid add-on removed to the end of its period is removed once; removing it again is 404 and asks the provider nothing', async (t) => {
  const w = await openBilling(t);
  await w.offer({ addons: ['reel_management', 'setup_automation'] }); // not offered since 1053; this file is about billing them, not offering them
  const shop = await w.business({ state: '29' });
  await shop.subscribe('t1');
  const res = await shop.buy('reel_management');
  assert.equal(res.status, 201, res.text);
  const paid = await w.one('SELECT billed_through FROM subscription_items WHERE id = $1', [res.json.item.id]);
  assert.ok(paid.billed_through, 'the line was charged when bought');

  assert.equal((await shop.api('DELETE', `/billing/items/${res.json.item.id}`)).status, 204);
  const row = await w.one('SELECT ends_at FROM subscription_items WHERE id = $1', [res.json.item.id]);
  assert.ok(new Date(row.ends_at) > new Date(), 'a paid line runs to the end of its period');
  const again = await shop.api('DELETE', `/billing/items/${res.json.item.id}`);
  assert.equal(again.status, 404, again.text);
  const audits = await w.sql(`SELECT count(*)::int AS n FROM audit_log WHERE tenant_id = $1 AND action = 'billing.item_removed'`, [shop.tenant.id]);
  assert.equal(audits[0].n, 1, 'removed once');
  const after = await w.one('SELECT ends_at FROM subscription_items WHERE id = $1', [res.json.item.id]);
  assert.equal(new Date(after.ends_at).getTime(), new Date(row.ends_at).getTime(), 'its end is unchanged');
});

test('r6-money: a line whose end another removal set ahead of this caller’s clock is never queued, removed or ended again', async (t) => {
  const w = await openBilling(t);
  await w.offer({ addons: ['reel_management', 'setup_automation'] }); // not offered since 1053; this file is about billing them, not offering them
  const shop = await w.business({ state: '29' });
  await shop.subscribe('t1');
  const res = await shop.api('POST', '/billing/items', item('reel_management'));
  assert.equal(res.status, 201, res.text);
  assert.equal((await shop.api('DELETE', `/billing/items/${res.json.item.id}`)).status, 204);
  // What a caller whose transaction began before the winner's sees on Postgres: the winner's ends_at is after its now().
  await w.sql(`UPDATE subscription_items SET ends_at = now() + interval '1 minute', provider_item_id = NULL WHERE id = $1`, [res.json.item.id]);
  assert.equal((await shop.api('DELETE', `/billing/items/${res.json.item.id}`)).status, 404);
  await w.sql(`UPDATE subscriptions SET current_period_end = now() + interval '1 hour' WHERE tenant_id = $1`, [shop.tenant.id]);
  assert.equal((await w.billing.renewals()).queued, 0, 'a removed line is never queued');
  assert.equal((await providerAddons(w, shop)).length, 0, 'nothing is charged for it');
  const audits = await w.sql(`SELECT count(*)::int AS n FROM audit_log WHERE tenant_id = $1 AND action = 'billing.item_removed'`, [shop.tenant.id]);
  assert.equal(audits[0].n, 1, 'removed once');
});
