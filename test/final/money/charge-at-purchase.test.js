// M-1 (review-money-compliance.md; user decision 2026-11-30): add-ons and DM packs are charged when they are bought, on a
// one-off Razorpay bill the owner pays on Razorpay's page, and granted only once that payment is in. Removing one afterwards
// never takes back a charge already taken. A bill is made once and paid once however often a request, the webhook or the
// reconcile repeats, and a purchase left unpaid ends ungranted.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { item, openBilling } from '../../p7/billing/support.js';

const providerAddons = async (w, shop) => {
  const s = await shop.sub();
  return (await w.rzp.get('/state')).addons.filter((a) => a.subscription_id === s.provider_subscription_id);
};
const packUnits = (w, shop) => w.one(
  `SELECT COALESCE(sum(i.quantity * a.units), 0)::int AS units FROM subscription_items i JOIN addons a ON a.code = i.addon_code
   WHERE i.tenant_id = $1 AND a.kind = 'pack' AND i.granted_at IS NOT NULL AND (i.ends_at IS NULL OR i.ends_at > now())`,
  [shop.tenant.id],
);
const feature = async (w, shop, name) => (await w.one('SELECT enabled FROM tenant_features WHERE tenant_id = $1 AND feature = $2', [shop.tenant.id, name]))?.enabled ?? false;
const alertsOf = (w, kind) => w.sql(`SELECT * FROM alerts WHERE audience = 'ops' AND kind = $1 ORDER BY id`, [kind]);

test('M-1: five DM packs are charged when bought, granted only once paid, and removing them later takes nothing back', async (t) => {
  const w = await openBilling(t);
  await w.offer({ addons: ['whatsapp', 'reel_management', 'ai_replies'] }); // not offered since 1053; this file is about billing them, not offering them
  const shop = await w.business({ state: '29' });
  await shop.subscribe('t1');
  const res = await shop.api('POST', '/billing/items', item('dm_pack', { quantity: 5 }));
  assert.equal(res.status, 201, res.text);
  assert.match(res.json.checkoutUrl ?? '', /^https:\/\/rzp\.io\/i\//, 'the owner is sent to Razorpay’s page to pay for it now');
  assert.equal((await packUnits(w, shop)).units, 0, 'nothing is granted before the payment');
  assert.deepEqual((await shop.api('GET', '/billing')).json.items, [], 'not running yet');
  assert.equal((await providerAddons(w, shop)).length, 0, 'not left for the next renewal');
  const [bill] = await shop.bills();
  assert.deepEqual([bill.kind, bill.status, Number(bill.amount_paise)], ['item', 'open', 5 * 29900 + 2 * 13455], 'five packs at Rs 299 with GST');

  await shop.pay(res.json.item.id);
  assert.equal((await packUnits(w, shop)).units, 50000, 'granted once paid');
  const invoices = await shop.invoices();
  assert.equal(invoices.length, 2, 'the plan’s invoice and the packs’ own invoice');
  const lines = await shop.lines(invoices[1].id);
  assert.deepEqual(lines.map((l) => [l.code, Number(l.quantity), Number(l.gross_paise)]), [['dm_pack', 5, 149500]]);
  const payments = await shop.payments();
  assert.equal(Number(payments.at(-1).amount_paise), Number(invoices[1].total_paise), 'the invoice is what Razorpay took');
  assert.equal(Number(invoices[1].id), Number(payments.at(-1).invoice_id));

  // Day 28: removed. The packs run to the end of the paid period; the charge stands, and nothing is credited.
  assert.equal((await shop.api('DELETE', `/billing/items/${res.json.item.id}`)).status, 204);
  const row = await w.one('SELECT ends_at, billed_through FROM subscription_items WHERE id = $1', [res.json.item.id]);
  assert.ok(new Date(row.ends_at) > new Date(), 'a paid line runs to the end of its period');
  assert.deepEqual((await shop.bills()).map((b) => b.status), ['paid']);
  assert.equal((await shop.payments()).filter((p) => p.status === 'captured').length, 2);
  assert.equal((await w.sql(`SELECT * FROM bhava_invoices WHERE tenant_id = $1 AND doc_type = 'credit_note'`, [shop.tenant.id])).length, 0);

  // The next renewal does not carry them again.
  await w.sql(`UPDATE subscriptions SET current_period_end = now() + interval '1 hour' WHERE tenant_id = $1`, [shop.tenant.id]);
  await w.sql(`UPDATE subscription_items SET ends_at = (SELECT current_period_end FROM subscriptions WHERE tenant_id = $1) WHERE id = $2`, [shop.tenant.id, res.json.item.id]);
  assert.equal((await w.billing.renewals()).queued, 0);
});

test('M-1: an add-on is granted only once paid, and the renewal after carries it like the plan', async (t) => {
  const w = await openBilling(t);
  await w.offer({ addons: ['whatsapp', 'reel_management', 'ai_replies'] }); // not offered since 1053; this file is about billing them, not offering them
  const shop = await w.business({ state: '29' });
  await shop.subscribe('t1');
  const res = await shop.api('POST', '/billing/items', item('whatsapp'));
  assert.equal(res.status, 201, res.text);
  assert.equal(await feature(w, shop, 'whatsapp_automation'), false, 'not switched on before the payment');
  // Asking again (the same add-on, a new request) answers the same purchase and the same page: one bill.
  const again = await shop.api('POST', '/billing/items', item('whatsapp'));
  assert.deepEqual([again.status, again.json.item.id, again.json.checkoutUrl], [201, res.json.item.id, res.json.checkoutUrl]);
  assert.equal((await w.rzp.get('/state')).bills.length, 1);

  await shop.pay(res.json.item.id);
  assert.equal(await feature(w, shop, 'whatsapp_automation'), true, 'switched on once paid');
  const paid = await w.one('SELECT billed_through FROM subscription_items WHERE id = $1', [res.json.item.id]);
  assert.equal(+new Date(paid.billed_through), +new Date((await shop.sub()).current_period_end), 'paid to the end of the plan’s period');
  assert.equal((await shop.api('POST', '/billing/items', item('whatsapp'))).status, 409, 'now it is had');

  await w.sql(`UPDATE subscriptions SET current_period_end = now() + interval '1 hour' WHERE tenant_id = $1`, [shop.tenant.id]);
  await w.sql(`UPDATE subscription_items SET billed_through = (SELECT current_period_end FROM subscriptions WHERE tenant_id = $1) WHERE id = $2`, [shop.tenant.id, res.json.item.id]);
  assert.equal((await w.billing.renewals()).queued, 1, 'the next period rides with the renewal');
  const out = await shop.charge();
  const lines = await shop.lines((await shop.invoices()).at(-1).id);
  assert.deepEqual(lines.map((l) => l.code), ['t1', 'whatsapp']);
  assert.equal(Number((await shop.invoices()).at(-1).total_paise), out.payment.amount);
});

test('M-1: with proration none a monthly add-on on a yearly plan is charged for the months begun of the year left, not twelve', async (t) => {
  const w = await openBilling(t);
  await w.offer({ addons: ['whatsapp', 'reel_management', 'ai_replies'] }); // not offered since 1053; this file is about billing them, not offering them
  // 'none' (a month begun is a month) is still a choice in the console; the default is 'daily' (migration 1036, PROVISIONAL).
  await w.sql(`UPDATE billing_settings SET proration = 'none'`);
  const shop = await w.business({ state: '29' });
  await shop.subscribe('t1', 'yearly');
  // 100 days of the year are left: four months begun.
  await w.sql(`UPDATE subscriptions SET current_period_start = now() - interval '265 days', current_period_end = now() + interval '100 days' WHERE tenant_id = $1`, [shop.tenant.id]);
  const res = await shop.api('POST', '/billing/items', item('reel_management'));
  assert.equal(res.status, 201, res.text);
  const [bill] = await shop.bills();
  assert.equal(bill.lines[0].quantity, 4, JSON.stringify(bill.lines[0]));
  assert.equal(Number(bill.lines[0].grossPaise), 4 * 300000);
});

test('M-1: a purchase is billed once and paid once: a lost answer, a repeated request, a repeated webhook and the reconcile', async (t) => {
  const w = await openBilling(t);
  await w.offer({ addons: ['whatsapp', 'reel_management', 'ai_replies'] }); // not offered since 1053; this file is about billing them, not offering them
  const shop = await w.business({ state: '29' });
  await shop.subscribe('t1');
  // Razorpay makes the bill but the answer is lost.
  await w.rzp.post('/faults', { kind: 'partial', then: 'timeout', times: 1, match: { method: 'POST', path: '/v1/invoices' } });
  const body = item('reel_management');
  const lost = await shop.api('POST', '/billing/items', body);
  assert.equal(lost.status, 409, lost.text);
  const retry = await shop.api('POST', '/billing/items', body);
  assert.equal(retry.status, 201, retry.text);
  assert.ok(retry.json.checkoutUrl);
  const posts = (await w.rzp.get('/calls')).calls.filter((c) => c.method === 'POST' && c.path === '/v1/invoices');
  assert.equal(posts.length, 1, 'the retry found the bill by its receipt: no second one');
  assert.equal((await w.rzp.get('/state')).bills.length, 1);

  // Paid, with the webhook delivered twice; then the reconcile runs twice.
  await shop.pay(retry.json.item.id, { duplicates: 1 });
  await w.billing.reconcile.run();
  await w.billing.reconcile.run();
  await w.settle();
  assert.equal((await shop.payments()).filter((p) => p.status === 'captured').length, 2, 'the plan and the purchase');
  assert.equal((await shop.invoices()).length, 2);
  assert.deepEqual((await shop.bills()).map((b) => b.status), ['paid']);
});

test('M-1: a payment whose webhook never came is found by the reconcile and granted once', async (t) => {
  const w = await openBilling(t);
  await w.offer({ addons: ['whatsapp', 'reel_management', 'ai_replies'] }); // not offered since 1053; this file is about billing them, not offering them
  const shop = await w.business({ state: '29' });
  await shop.subscribe('t1');
  const res = await shop.api('POST', '/billing/items', item('dm_pack'));
  await shop.pay(res.json.item.id, { hold: true });
  assert.equal((await packUnits(w, shop)).units, 0, 'nothing came in');
  const runs = await Promise.all([w.billing.reconcile.run(), w.billing.reconcile.run()]);
  await w.settle();
  assert.ok(runs.some((r) => r.stored === 1), JSON.stringify(runs));
  assert.equal((await packUnits(w, shop)).units, 10000);
  assert.equal((await alertsOf(w, 'billing.reconcile_missed')).length, 1);
  await w.rzp.post('/webhooks/flush', {});
  await w.settle();
  assert.equal((await shop.invoices()).length, 2, 'the late webhook changes nothing');
  assert.equal((await packUnits(w, shop)).units, 10000);
});

test('M-1: a purchase not paid is never granted: removed, its bill is cancelled; left, it ends when its pay window does', async (t) => {
  const w = await openBilling(t);
  await w.offer({ addons: ['whatsapp', 'reel_management', 'ai_replies'] }); // not offered since 1053; this file is about billing them, not offering them
  const shop = await w.business({ state: '29' });
  await shop.subscribe('t1');
  const removed = await shop.api('POST', '/billing/items', item('ai_replies'));
  assert.equal((await shop.api('DELETE', `/billing/items/${removed.json.item.id}`)).status, 204);
  const left = await shop.api('POST', '/billing/items', item('dm_pack'));
  let bills = (await w.rzp.get('/state')).bills;
  assert.deepEqual(bills.map((b) => b.status), ['cancelled', 'issued'], 'the removed purchase can no longer be paid');

  await w.sql(`UPDATE billing_charges SET expires_at = now() - interval '1 minute' WHERE item_id = $1`, [left.json.item.id]);
  const done = await w.billing.reconcile.run();
  assert.equal(done.billsEnded, 1, JSON.stringify(done));
  bills = (await w.rzp.get('/state')).bills;
  assert.deepEqual(bills.map((b) => b.status), ['cancelled', 'cancelled']);
  assert.deepEqual((await shop.bills()).map((b) => b.status), ['cancelled', 'cancelled']);
  const rows = await w.sql('SELECT granted_at, ends_at FROM subscription_items WHERE tenant_id = $1 ORDER BY id', [shop.tenant.id]);
  assert.ok(rows.every((r) => r.granted_at === null && r.ends_at), 'never granted, ended');
  assert.equal(await feature(w, shop, 'ai_replies'), false);
  assert.equal((await packUnits(w, shop)).units, 0);
  // The simulator answers a payment it takes with a body that has no status, so only a refusal (a thrown 409) passes here.
  await assert.rejects(() => w.rzp.post('/invoices/pay', { id: bills[1].id }), (err) => err.status === 409, 'Razorpay will not take a payment for it');
  // Bought again: a new purchase, a new bill.
  assert.equal((await shop.buy('ai_replies')).status, 201);
  assert.equal(await feature(w, shop, 'ai_replies'), true);
});
