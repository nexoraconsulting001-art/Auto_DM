// PROVISIONAL (R9-BILL decision 2, 2026-12-04, user to confirm): an unpaid monthly pass-through bill (WhatsApp, AI and
// courier costs) takes the same path as an unpaid plan, with the same settings: billing_settings.grace_days of grace from
// when it can be paid, a reminder a day, then the same reversible suspension (the owner-locked pause of sends and
// tenants.status 'suspended'), lifted when the bill is paid or Bhava's team resumes billing. The seller console's billing
// page and the Platform Console's business billing page list the bills due.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createBilling } from '../../../src/modules/billing/service.js';
import { DAY, openBilling } from '../../p7/billing/support.js';

const lastMonth = `date_trunc('month', now() AT TIME ZONE 'Asia/Kolkata' - interval '1 month')::date`;
const later = (w, ms) => createBilling(w.app.ctx, { now: () => new Date(Date.now() + ms) });
const ownerAlerts = (w, shop, kind) => w.sql(`SELECT * FROM alerts WHERE tenant_id = $1 AND audience = 'owner' AND kind = $2 ORDER BY id`, [shop.tenant.id, kind]);
const told = async (w, shop, kind) => (await ownerAlerts(w, shop, kind)).length + (await w.sql('SELECT 1 FROM notification_events WHERE tenant_id = $1 AND kind = $2', [shop.tenant.id, kind])).length;
const paused = async (w, shop) => (await w.one('SELECT paused, paused_by FROM compliance_settings WHERE tenant_id = $1', [shop.tenant.id])) ?? { paused: false, paused_by: null };
const tenantStatus = async (w, shop) => w.one('SELECT status, billing_suspended_from FROM tenants WHERE id = $1', [shop.tenant.id]);

/** A business on a paid plan with last month's WhatsApp costs on their own bill, made at Razorpay and not paid. */
async function billedShop(w) {
  const shop = await w.business({ state: '29' });
  await shop.subscribe('t1');
  await shop.in(() => w.app.db.query(
    `INSERT INTO usage_events (tenant_id, meter, quantity, cost_paise, idempotency_key, occurred_at) VALUES ($1, 'whatsapp_messages', 2000, 157000, 'wa:last', (${lastMonth})::timestamp + interval '10 days')`,
    [shop.tenant.id],
  ));
  assert.equal((await w.billing.renewals()).passThrough, 1);
  const [bill] = await shop.bills();
  assert.deepEqual([bill.kind, bill.status], ['pass_through', 'open']);
  assert.ok(bill.provider_invoice_id, 'made at Razorpay: it can be paid');
  return { shop, bill };
}

test('R9-BILL 2: an unpaid pass-through bill gets the plan\'s grace and reminders, then suspends the business; paying it lifts the suspension', async (t) => {
  const w = await openBilling(t);
  const { shop, bill } = await billedShop(w);
  const days = (new Date(bill.grace_until) - Date.now()) / DAY;
  assert.ok(days > 1.9 && days <= 2.01, `grace_days of grace (2 by default) from when it can be paid, got ${days}`);

  // The seller console lists it as due.
  let plan = (await shop.api('GET', '/billing')).json;
  assert.deepEqual(plan.billsDue.map((b) => [b.id, b.amountPaise, b.suspended, Boolean(b.payUrl)]), [[Number(bill.id), Number(bill.amount_paise), false, true]]);
  assert.equal(+new Date(plan.billsDue[0].graceUntil), +new Date(bill.grace_until));

  // Reminders, one a day, as for a plan.
  assert.equal((await later(w, DAY / 2).graceSweep()).reminded, 1);
  await later(w, DAY / 2).graceSweep();
  assert.equal(await told(w, shop, 'billing.grace_reminder'), 1);
  assert.equal((await paused(w, shop)).paused, false, 'nothing is held during grace');

  // Grace over: the same suspension as an unpaid plan, once.
  const afterGrace = later(w, 3 * DAY);
  assert.equal((await afterGrace.graceSweep()).suspended, 1);
  assert.equal((await afterGrace.graceSweep()).suspended, 0, 'once');
  const pause = await paused(w, shop);
  assert.deepEqual([pause.paused, pause.paused_by], [true, 'billing']);
  assert.deepEqual(await tenantStatus(w, shop), { status: 'suspended', billing_suspended_from: 'active' });
  assert.equal(await told(w, shop, 'billing.suspended'), 1);
  assert.equal((await shop.sub()).status, 'active', 'the plan itself is paid');
  const resume = await shop.api('POST', '/compliance/resume');
  assert.equal(resume.status, 403, 'the owner cannot lift it');
  plan = (await shop.api('GET', '/billing')).json;
  assert.equal(plan.billsDue[0].suspended, true);
  const view = await shop.in(() => w.billing.platform.view());
  assert.deepEqual(view.billsDue.map((b) => [b.id, b.suspended]), [[Number(bill.id), true]], 'our team sees it on the business\'s billing page');

  // Paid on Razorpay's page: the suspension is lifted and the business is back as it was.
  await w.payBill(bill.provider_invoice_id);
  assert.equal((await paused(w, shop)).paused, false);
  assert.deepEqual(await tenantStatus(w, shop), { status: 'active', billing_suspended_from: null });
  assert.equal(await told(w, shop, 'billing.resumed'), 1);
  assert.deepEqual((await shop.api('GET', '/billing')).json.billsDue, []);
  assert.equal((await later(w, 4 * DAY).graceSweep()).suspended, 0, 'a paid bill suspends nothing');
});

test('R9-BILL 2: a paid plan does not lift a bill\'s suspension, nor a paid bill the plan\'s; Bhava\'s team resuming lifts both for good', async (t) => {
  const w = await openBilling(t);
  const { shop, bill } = await billedShop(w);
  assert.equal((await later(w, 3 * DAY).graceSweep()).suspended, 1);
  assert.equal((await paused(w, shop)).paused, true);

  // The plan renews and is paid: the bill still holds the business.
  const s = await shop.sub();
  await w.rzp.post('/clock', { advanceMs: 1000 });
  await w.rzp.post('/subscriptions/charge', { id: s.provider_subscription_id, outcome: 'charged' });
  await w.settle();
  assert.equal((await paused(w, shop)).paused, true, 'the bill is still unpaid');
  assert.equal((await tenantStatus(w, shop)).status, 'suspended');
  await later(w, 3 * DAY).graceSweep();
  assert.equal((await tenantStatus(w, shop)).status, 'suspended', 'and the sweep keeps it so');

  // Bhava's team resumes billing: the bill no longer suspends (it is still owed), and the next sweep does not suspend again.
  await shop.in(() => w.billing.platform.resume({ reason: 'Agreed to pay next week' }, 'platform:1'));
  assert.equal((await paused(w, shop)).paused, false);
  assert.deepEqual(await tenantStatus(w, shop), { status: 'active', billing_suspended_from: null });
  assert.equal((await later(w, 4 * DAY).graceSweep()).suspended, 0);
  assert.equal((await paused(w, shop)).paused, false);
  const [still] = await shop.bills();
  assert.equal(still.status, 'open', 'still owed');
  assert.ok(still.hold_released_at);
  assert.equal(Number(still.id), Number(bill.id));
});

test('R9-BILL 2: a bill paid while the plan itself is suspended leaves the plan\'s suspension in place', async (t) => {
  const w = await openBilling(t);
  const { shop, bill } = await billedShop(w);
  assert.equal((await later(w, 3 * DAY).graceSweep()).suspended, 1);
  await shop.in(() => w.billing.platform.suspend({ reason: 'Plan payment refused' }, 'platform:1'));
  await w.payBill(bill.provider_invoice_id);
  assert.equal((await shop.sub()).status, 'suspended');
  assert.equal((await paused(w, shop)).paused, true, 'the plan still holds the business');
  assert.equal((await tenantStatus(w, shop)).status, 'suspended');
});
