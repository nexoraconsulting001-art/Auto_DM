// M-2 (review-money-compliance.md; user decision 2026-11-30): WhatsApp, AI and monthly-billed courier costs have their own
// monthly bill, whatever the plan or its cycle, and a final bill when a seller's paid subscription ends. They never ride on a
// renewal, so a yearly plan is billed monthly and a seller who leaves is still billed. Each bill is made once, paid once,
// and read back by the billing reconcile.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { usageFor } from '../../../src/modules/usage/index.js';
import { openBilling } from '../../p7/billing/support.js';

const lastMonth = `date_trunc('month', now() AT TIME ZONE 'Asia/Kolkata' - interval '1 month')::date`;
const thisMonth = `date_trunc('month', now() AT TIME ZONE 'Asia/Kolkata')::date`;
const usage = (w, shop, { meter = 'whatsapp_messages', quantity, cost, key, at = 'now()' }) => shop.in(() => w.app.db.query(
  `INSERT INTO usage_events (tenant_id, meter, quantity, cost_paise, idempotency_key, occurred_at) VALUES ($1, $2, $3, $4, $5, ${at})`,
  [shop.tenant.id, meter, quantity, cost, key],
));
const shipping = (w, shop, { amount, ref, period = lastMonth }) => w.sql(
  `INSERT INTO pass_through_charges (tenant_id, kind, amount_paise, quantity, period, collected_by, source_ref) VALUES ($1, 'shipping', $2, 1, ${period}, 'invoice', $3)`,
  [shop.tenant.id, amount, ref],
);
const providerAddons = async (w, shop) => {
  const s = await shop.sub();
  return (await w.rzp.get('/state')).addons.filter((a) => a.subscription_id === s.provider_subscription_id);
};

test('M-2: a yearly plan’s WhatsApp, AI and courier costs of last month are billed this month on their own bill, not at the yearly renewal', async (t) => {
  const w = await openBilling(t);
  const shop = await w.business({ state: '27' });
  await shop.subscribe('t1', 'yearly');
  const inLastMonth = `(${lastMonth})::timestamp + interval '10 days'`;
  await usage(w, shop, { quantity: 2000, cost: 157000, key: 'wa:last', at: inLastMonth });
  await usage(w, shop, { meter: 'ai_units', quantity: 300, cost: 4501, key: 'ai:last', at: inLastMonth });
  await shipping(w, shop, { amount: 8500, ref: 'shipment:1' });
  await shipping(w, shop, { amount: 6000, ref: 'shipment:2' });

  const done = await w.billing.renewals();
  assert.equal(done.passThrough, 1, JSON.stringify(done));
  assert.equal((await w.billing.renewals()).passThrough, 0, 'one bill a month');
  assert.equal((await providerAddons(w, shop)).length, 0, 'nothing waits for the renewal a year away');
  const [bill] = await shop.bills();
  assert.deepEqual([bill.kind, bill.status], ['pass_through', 'open']);
  const rzpBills = (await w.rzp.get('/state')).bills;
  assert.equal(rzpBills.length, 1);
  assert.equal(rzpBills[0].amount, Number(bill.amount_paise), 'Razorpay asks for exactly the bill');

  const paid = await w.payBill(bill.provider_invoice_id);
  const invoice = (await shop.invoices()).at(-1);
  const lines = await shop.lines(invoice.id);
  assert.deepEqual(lines.map((l) => [l.code, Number(l.quantity), Number(l.gross_paise), Number(l.discount_paise)]).sort(), [['ai', 300, 4501, 0], ['shipping', 2, 14500, 0], ['whatsapp', 2000, 157000, 0]], 'at cost, with counts');
  assert.match(lines.find((l) => l.code === 'shipping').description, /^Shipping at cost/);
  assert.ok(lines.every((l) => Number(l.igst_paise) > 0 && Number(l.cgst_paise) === 0), 'IGST for another state');
  assert.equal(Number(invoice.total_paise), paid.payment.amount, 'the invoice is what Razorpay took');
  const rows = await w.sql(`SELECT invoice_id FROM pass_through_charges WHERE tenant_id = $1 AND collected_by = 'invoice'`, [shop.tenant.id]);
  assert.ok(rows.length >= 3 && rows.every((r) => Number(r.invoice_id) === Number(invoice.id)), 'each cost names the invoice that carries it');
  assert.equal((await w.sql(`SELECT 1 FROM alerts WHERE kind = 'billing.amount_mismatch'`)).length, 0);
});

test('M-2: a seller who leaves gets a final bill for its costs so far, and what it uses after is still billed once', async (t) => {
  const w = await openBilling(t);
  const shop = await w.business({ state: '29' });
  await shop.subscribe('t1');
  await usage(w, shop, { quantity: 100, cost: 7850, key: 'wa:now:1' });
  await shipping(w, shop, { amount: 8500, ref: 'shipment:9', period: thisMonth });
  // The subscription ends (Razorpay cancels it): the month is still open, and nothing will renew.
  await w.rzp.post('/subscriptions/cancel', { id: (await shop.sub()).provider_subscription_id });
  await w.settle();
  assert.equal((await shop.sub()).status, 'cancelled');
  const [final] = await shop.bills();
  assert.ok(final, 'a final bill is made when the subscription ends');
  assert.match(final.charge_key, /^pt-final:/);
  assert.deepEqual(final.lines.map((l) => [l.code, l.quantity, l.grossPaise]).sort(), [['shipping', 1, 8500], ['whatsapp', 100, 7850]]);
  await w.payBill(final.provider_invoice_id);

  // Used after the final bill, in the same month: on the next monthly bill, and only what came after.
  await usage(w, shop, { quantity: 40, cost: 3140, key: 'wa:now:2' });
  await usageFor(w.app.ctx).sweepPassThrough();
  const rows = await w.sql(`SELECT source_ref, amount_paise, quantity, billing_charge_id FROM pass_through_charges WHERE tenant_id = $1 AND kind = 'whatsapp' ORDER BY id`, [shop.tenant.id]);
  assert.deepEqual(rows.map((r) => [Number(r.amount_paise), Number(r.quantity), r.billing_charge_id === null]), [[7850, 100, false], [3140, 40, true]], 'the billed row is never changed; the rest is its own row');
  // Next month: the monthly bill takes the rest, once.
  await w.sql(`UPDATE pass_through_charges SET period = ${lastMonth} WHERE tenant_id = $1 AND billing_charge_id IS NULL`, [shop.tenant.id]);
  assert.equal((await w.billing.renewals()).passThrough, 1, 'Free or cancelled, it is still billed');
  const bills = await shop.bills();
  assert.deepEqual(bills.at(-1).lines.map((l) => [l.code, l.quantity, l.grossPaise]), [['whatsapp', 40, 3140]]);
});

test('M-2: a seller moved to Free after grace gets its final bill; a scheduled move to Free queues nothing on a subscription that will not charge again', async (t) => {
  const w = await openBilling(t);
  const leaving = await w.business({ state: '29' });
  await leaving.subscribe('t1');
  await shipping(w, leaving, { amount: 12000, ref: 'shipment:5' });
  assert.equal((await leaving.change('free')).status, 200);
  await w.sql(`UPDATE subscriptions SET current_period_end = now() + interval '1 hour' WHERE tenant_id = $1`, [leaving.tenant.id]);
  await w.billing.renewals();
  assert.equal((await providerAddons(w, leaving)).length, 0, 'nothing rides on the ending subscription');
  assert.equal((await leaving.bills()).length, 1, 'last month is on its own bill');

  await w.sql(`UPDATE billing_settings SET after_grace = 'move_to_free'`);
  const late = await w.business({ state: '29' });
  await late.subscribe('t1');
  await usage(w, late, { quantity: 10, cost: 785, key: 'wa:late' });
  await w.sql(`UPDATE subscriptions SET status = 'grace', grace_until = now() - interval '1 minute' WHERE tenant_id = $1`, [late.tenant.id]);
  await w.billing.graceSweep();
  assert.equal((await late.sub()).status, 'cancelled');
  const [final] = await late.bills();
  assert.ok(final, 'moved to Free: its costs so far are billed');
  assert.deepEqual(final.lines.map((l) => [l.code, l.grossPaise]), [['whatsapp', 785]]);
});

test('M-2: a bill whose Razorpay answer was lost is made once by the reconcile, and its payment applied once though no webhook came', async (t) => {
  const w = await openBilling(t);
  const shop = await w.business({ state: '29' });
  await shop.subscribe('t1');
  await shipping(w, shop, { amount: 9900, ref: 'shipment:3' });
  await w.rzp.post('/faults', { kind: 'partial', then: 'timeout', times: 1, match: { method: 'POST', path: '/v1/invoices' } });
  assert.equal((await w.billing.renewals()).passThrough, 1);
  const [bill] = await shop.bills();
  assert.equal(bill.provider_invoice_id, null, 'the answer was lost');
  await Promise.all([w.billing.reconcile.run(), w.billing.reconcile.run()]);
  const [opened] = await shop.bills();
  assert.ok(opened.provider_invoice_id, 'found by its receipt');
  assert.equal((await w.rzp.get('/state')).bills.length, 1, 'one bill at Razorpay');

  await w.payBill(opened.provider_invoice_id, { hold: true });
  const runs = [await w.billing.reconcile.run(), await w.billing.reconcile.run()];
  await w.settle();
  assert.deepEqual(runs.map((r) => r.stored), [1, 0]);
  await w.rzp.post('/webhooks/flush', {});
  await w.settle();
  assert.deepEqual((await shop.bills()).map((b) => b.status), ['paid']);
  assert.equal((await shop.payments()).filter((p) => p.status === 'captured').length, 2, 'the plan and the bill, once each');
  assert.equal((await shop.invoices()).length, 2);
});
