// M3 (review-suspicions-verified.md): an upgrade "now" used to move the subscription to the dearer plan at once and leave the
// charge to Razorpay. Where Razorpay takes nothing at once (the simulator's PATCH schedule_change_at 'now' charges nothing), a
// business could use the top plan for a period, move back before the renewal and only ever pay for the lower plan. Under the
// charge-at-purchase principle (M-1, user decision 2026-11-30) the difference for the rest of the period is charged first, on
// its own bill, and the dearer plan is granted only once that is paid. A plan change asked for before then ends the bill.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openBilling } from '../../p7/billing/support.js';

const providerSub = async (w, shop) => {
  const s = await shop.sub();
  return (await w.rzp.get('/state')).subscriptions.find((x) => x.id === s.provider_subscription_id);
};
const planOfProvider = async (w, id) => (await w.one('SELECT plan_code, cycle FROM provider_plans WHERE provider_plan_id = $1', [id])) ?? null;
const alertsOf = (w, kind) => w.sql(`SELECT * FROM alerts WHERE audience = 'ops' AND kind = $1 ORDER BY id`, [kind]);
const planBills = (w, shop) => w.sql(`SELECT * FROM billing_charges WHERE tenant_id = $1 AND kind = 'plan' ORDER BY id`, [shop.tenant.id]);

test('M3: an upgrade is not granted before it is paid, and a downgrade before the payment ends its bill: no free month on the top plan', async (t) => {
  const w = await openBilling(t);
  const shop = await w.business({ state: '29' });
  await shop.subscribe('t1');
  const before = await providerSub(w, shop);

  const up = await shop.change('t3');
  assert.equal(up.status, 200, up.text);
  assert.match(up.json.checkoutUrl ?? '', /^https:\/\/rzp\.io\/i\//, 'the owner is sent to pay the difference first');
  assert.equal((await shop.tenantRow()).plan, 't1', 'not on the dearer plan before it is paid');
  assert.equal((await shop.sub()).plan, 't1');
  assert.equal(up.json.plan.plan, 't1');
  const rzpSub = await providerSub(w, shop);
  assert.equal(rzpSub.plan_id, before.plan_id, 'Razorpay still charges the plan that is paid for');
  const [bill] = await planBills(w, shop);
  // The launch offer (30%) applies to the plan, so to the difference: (39,999 - 499) rupees, less 30%, plus 18% GST.
  assert.deepEqual([bill.status, bill.plan_code, Number(bill.lines[0].grossPaise), Number(bill.lines[0].discountPaise), Number(bill.amount_paise)], ['open', 't3', 350000, 105000, 289100]);

  // Asked again: the same bill and page.
  const again = await shop.change('t3');
  assert.deepEqual([again.status, again.json.checkoutUrl], [200, up.json.checkoutUrl]);
  assert.equal((await planBills(w, shop)).length, 1);

  // The owner moves back down before paying: nothing was granted, and the bill can no longer be paid.
  const down = await shop.change('t1');
  assert.equal(down.status, 200, down.text);
  assert.deepEqual((await planBills(w, shop)).map((b) => b.status), ['cancelled']);
  const rzpBill = (await w.rzp.get('/state')).bills.find((b) => b.id === bill.provider_invoice_id);
  assert.equal(rzpBill.status, 'cancelled');
  await assert.rejects(w.rzp.post('/invoices/pay', { id: bill.provider_invoice_id }), 'Razorpay will not take a payment for it');

  // The renewal charges the lower plan, and the business was never on the dearer one.
  const out = await shop.charge();
  assert.equal((await shop.tenantRow()).plan, 't1');
  const changes = await w.sql('SELECT to_plan FROM plan_changes WHERE tenant_id = $1 ORDER BY id', [shop.tenant.id]);
  assert.ok(!changes.some((c) => c.to_plan === 't3'), JSON.stringify(changes));
  assert.equal(Number((await shop.invoices()).at(-1).total_paise), out.payment.amount);
});

test('M3: a paid upgrade is granted at once, invoiced for what was taken, and Razorpay charges the dearer plan from the next cycle', async (t) => {
  const w = await openBilling(t);
  const shop = await w.business({ state: '29' });
  await shop.subscribe('t1');
  const before = await providerSub(w, shop);
  const up = await shop.change('t3');
  assert.equal(up.status, 200, up.text);
  const [bill] = await planBills(w, shop);

  await w.payBill(bill.provider_invoice_id, { duplicates: 1 });
  assert.equal((await shop.tenantRow()).plan, 't3', 'granted once paid');
  const s = await shop.sub();
  assert.deepEqual([s.plan, s.cycle, s.next_plan], ['t3', 'monthly', null]);
  assert.deepEqual((await planBills(w, shop)).map((b) => b.status), ['paid']);
  const invoices = await shop.invoices();
  assert.equal(invoices.length, 2, 'the plan’s first invoice and the upgrade’s');
  const lines = await shop.lines(invoices[1].id);
  assert.deepEqual(lines.map((l) => [l.kind, l.code, Number(l.gross_paise)]), [['plan', 't3', 350000]]);
  const payments = (await shop.payments()).filter((p) => p.status === 'captured');
  assert.equal(payments.length, 2, 'the duplicate delivery is one payment');
  assert.equal(Number(payments.at(-1).amount_paise), Number(invoices[1].total_paise));

  // Razorpay was not asked to change the plan now (it might charge again): the dearer plan from the next cycle.
  const rzpSub = await providerSub(w, shop);
  assert.equal(rzpSub.plan_id, before.plan_id);
  assert.equal(rzpSub.has_scheduled_changes, true);
  const out = await shop.charge();
  assert.equal((await planOfProvider(w, (await providerSub(w, shop)).plan_id)).plan_code, 't3');
  const renewal = (await shop.invoices()).at(-1);
  assert.deepEqual((await shop.lines(renewal.id)).map((l) => l.code), ['t3']);
  assert.equal(Number(renewal.total_paise), out.payment.amount);
  assert.equal((await alertsOf(w, 'billing.amount_mismatch')).length, 0);
  assert.equal((await shop.tenantRow()).plan, 't3');

  // Moving down after a paid upgrade waits for the end of the period, as any downgrade.
  const down = await shop.change('t1');
  assert.deepEqual([down.status, down.json.effective], [200, 'period_end']);
  assert.equal((await shop.tenantRow()).plan, 't3');
});

test('M3: with daily proration the difference is charged for the days left of the period', async (t) => {
  const w = await openBilling(t);
  await w.sql(`UPDATE billing_settings SET proration = 'daily'`);
  const shop = await w.business({ state: '29' });
  await shop.subscribe('t1');
  await w.sql(`UPDATE subscriptions SET current_period_start = now() - interval '20 days', current_period_end = now() + interval '10 days' WHERE tenant_id = $1`, [shop.tenant.id]);
  const up = await shop.change('t2');
  assert.equal(up.status, 200, up.text);
  const [bill] = await planBills(w, shop);
  assert.equal(Number(bill.lines[0].grossPaise), Math.floor(((149900 - 49900) * 10) / 30), JSON.stringify(bill.lines[0]));
  assert.match(bill.lines[0].description, /10 of 30 days/);
});

test('M3: an upgrade left unpaid ends with its pay window and is never granted; a paid one after the period moved on is not granted', async (t) => {
  const w = await openBilling(t);
  const shop = await w.business({ state: '29' });
  await shop.subscribe('t1');
  // t3, the dearest plan still offered (t4 is not since migration 1053): any upgrade left unpaid ends the same way.
  assert.equal((await shop.change('t3')).status, 200);
  await w.sql(`UPDATE billing_charges SET expires_at = now() - interval '1 minute' WHERE tenant_id = $1 AND kind = 'plan'`, [shop.tenant.id]);
  const done = await w.billing.reconcile.run();
  assert.equal(done.billsEnded, 1, JSON.stringify(done));
  assert.deepEqual((await planBills(w, shop)).map((b) => b.status), ['cancelled']);
  assert.equal((await shop.tenantRow()).plan, 't1');

  // Upgraded again, then the period renews at the old price before the bill is paid: the payment does not buy the new period.
  assert.equal((await shop.change('t2')).status, 200);
  const [, bill] = await planBills(w, shop);
  await shop.charge();
  await w.payBill(bill.provider_invoice_id);
  assert.equal((await shop.tenantRow()).plan, 't1', 'the period it was priced for is over');
  assert.equal((await alertsOf(w, 'billing.upgrade_paid_late')).length, 1);
});

test('M3: a renewal whose period ends at the same second as the one the upgrade was priced for still counts as the period moving on', async (t) => {
  const w = await openBilling(t);
  // Razorpay's periods are whole seconds: a renewal charged in the same second as the last one ends at the same second.
  await w.rzp.post('/clock', { freeze: true });
  const shop = await w.business({ state: '29' });
  await shop.subscribe('t1');
  assert.equal((await shop.change('t2')).status, 200);
  const [bill] = await planBills(w, shop);
  const before = (await shop.sub()).current_period_end;
  await shop.charge();
  assert.equal(+new Date((await shop.sub()).current_period_end), +new Date(before), 'the same end, a new period');
  await w.payBill(bill.provider_invoice_id);
  assert.equal((await shop.tenantRow()).plan, 't1', 'the renewal charged the old price for the period the upgrade was priced for');
  assert.equal((await alertsOf(w, 'billing.upgrade_paid_late')).length, 1);
});

test('M3: an upgrade is refused while the plan renews within the pay window', async (t) => {
  const w = await openBilling(t);
  const shop = await w.business({ state: '29' });
  await shop.subscribe('t1');
  await w.sql(`UPDATE subscriptions SET current_period_end = now() + interval '1 hour' WHERE tenant_id = $1`, [shop.tenant.id]);
  const res = await shop.change('t3');
  assert.deepEqual([res.status, res.json.reason ?? res.json.details?.reason], [409, 'renewing'], res.text);
  assert.equal((await planBills(w, shop)).length, 0);
  assert.equal((await shop.tenantRow()).plan, 't1');
});
