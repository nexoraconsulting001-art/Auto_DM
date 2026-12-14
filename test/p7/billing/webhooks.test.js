// The billing webhook's edges (PRD 5.12, F-51, F-52): what is kept of an event (ids, amounts, statuses, times; never a card
// or a VPA in the clear), the event id it is kept under, bodies that are not events, and each kind of event that is stored
// and ignored, with the ops alert that money taken on something Bhava doesn't know about must raise.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { cleanBillingEvent } from '../../../src/modules/billing/webhooks.js';
import { openBilling } from './support.js';

test('what is kept of an event: well-formed ids, whole positive times, whole amounts, plain words, the business from the notes only when it is a number', () => {
  const body = {
    event: 'subscription.charged<script>', created_at: 1_790_000_000,
    payload: {
      subscription: { entity: { id: 'sub_ABC123', status: 'active!', plan_id: 'plan_1', customer_id: 'cust 1', current_start: 0, current_end: 1.5, paid_count: 3, notes: { tenant: '42' } } },
      payment: { entity: { id: 'pay_1', status: 'captured', amount: 49_900, currency: 'INR', method: 'card', error_code: '', invoice_id: 'inv_9', created_at: -5, card_id: 'card_77', vpa: 'asha@upi', email: 'asha@example.com', contact: '+919876543210' } },
      invoice: { entity: { id: 'inv_9', status: 'paid', payment_id: 'pay_1', subscription_id: 'sub_ABC123', amount: 0 } },
    },
  };
  const kept = cleanBillingEvent(body);
  assert.deepEqual(kept, {
    event: 'subscription.chargedscript', createdAt: 1_790_000_000,
    subscription: { id: 'sub_ABC123', status: 'active', planId: 'plan_1', customerId: null, currentStart: null, currentEnd: null, paidCount: 3, tenant: 42 },
    payment: { id: 'pay_1', status: 'captured', amountPaise: 49_900, currency: 'INR', method: 'card', errorCode: '', invoiceId: 'inv_9', createdAt: null, methodMark: 'card_77' },
    invoice: { id: 'inv_9', status: 'paid', paymentId: 'pay_1', subscriptionId: 'sub_ABC123', amountPaise: 0 },
  });
  assert.doesNotMatch(JSON.stringify(kept), /asha|example|9876543210/, 'no email, phone or VPA');

  const mark = (payment) => cleanBillingEvent({ event: 'x', payload: { payment: { entity: { id: 'pay_2', ...payment } } } }).payment.methodMark;
  assert.equal(mark({ card: { id: 'card_88' }, vpa: 'v@upi' }), 'card_88', 'the card\'s own id when only the card object has it');
  assert.equal(mark({ vpa: 'asha.r@okbank' }), 'asha.rokbank', 'else the UPI handle, as a plain word (kept only as a keyed hash later)');
  assert.equal(mark({}), '');

  const odd = cleanBillingEvent({
    event: 7, created_at: '1790000000',
    payload: {
      subscription: { entity: { id: 'sub_1 OR 1=1', notes: { tenant: '42abc' }, paid_count: 1.5, current_start: 1_790_000_001 } },
      payment: { entity: { id: `p${'x'.repeat(80)}`, amount: -1, status: 7 } },
      invoice: { entity: { id: 'inv_1', amount: 10.5 } },
    },
  });
  assert.deepEqual([odd.event, odd.createdAt], ['', null]);
  assert.deepEqual([odd.subscription.id, odd.subscription.tenant, odd.subscription.paidCount, odd.subscription.currentStart], [null, null, null, 1_790_000_001]);
  assert.deepEqual([odd.payment.id, odd.payment.amountPaise, odd.payment.status], [null, null, '']);
  assert.equal(odd.invoice.amountPaise, null);
  assert.equal(cleanBillingEvent({ payload: { subscription: { entity: { id: 's_1', notes: { tenant: 'x42' } } } } }).subscription.tenant, null);
  assert.equal(cleanBillingEvent({ payload: { subscription: { entity: { id: 's_1', notes: { tenant: 12_345_678_901 } } } } }).subscription.tenant, null, 'eleven digits is not a business id');
  assert.equal(cleanBillingEvent({ payload: { subscription: { entity: { id: 's_1', notes: { tenant: 7 } } } } }).subscription.tenant, 7);
  assert.equal(cleanBillingEvent({ payload: { subscription: { entity: { id: 's_1' } } } }).subscription.tenant, null);

  const empty = cleanBillingEvent({ event: 'a', payload: 'nope' });
  assert.deepEqual([empty.subscription, empty.payment, empty.invoice], [null, null, null]);
  assert.deepEqual(cleanBillingEvent({ event: 'a', payload: { payment: { entity: 'x' }, invoice: {} } }).payment, null);
  assert.equal(cleanBillingEvent(null).event, '');
});

const alertsOf = (w, kind) => w.sql(`SELECT tenant_id, message FROM alerts WHERE audience = 'ops' AND kind = $1 ORDER BY id`, [kind]);
const eventByType = async (w, type) => (await w.events()).filter((e) => e.event_type === type).at(-1);
const charged = (subId, { status = 'captured', tenant, payId = `pay_${crypto.randomBytes(4).toString('hex')}` } = {}) => ({
  entity: 'event', event: 'subscription.charged', created_at: Math.floor(Date.now() / 1000),
  payload: { subscription: { entity: { id: subId, status: 'active', ...(tenant ? { notes: { tenant: String(tenant) } } : {}) } }, payment: { entity: { id: payId, status, amount: 1000, currency: 'INR' } } },
});

test('the webhook: bodies that are not events are refused; the event id is the header when well-formed, else the body\'s hash', async (t) => {
  const w = await openBilling(t);
  for (const raw of ['[]', 'null', '"text"', '{"event":5}', '{"payload":{}}']) {
    assert.equal((await w.hook(raw)).status, 400, raw);
  }
  assert.equal((await w.events()).length, 0, 'nothing stored');

  const body = (n) => JSON.stringify({ entity: 'event', event: 'subscription.updated', created_at: n, payload: {} });
  const sha = (raw) => `sha256:${crypto.createHash('sha256').update(raw).digest('hex')}`;
  const ids = [
    ['evt_Ok-1.2:3', 'evt_Ok-1.2:3'], ['bad id', null], ['x'.repeat(201), null], ['', null], ['evt/1', null], ['y'.repeat(200), 'y'.repeat(200)],
  ];
  let n = 1;
  for (const [header, kept] of ids) {
    const raw = body(n++);
    assert.equal((await w.hook(raw, { eventId: header })).status, 200, header);
    const [row] = await w.sql(`SELECT event_id FROM provider_webhook_events WHERE scope = 'billing' ORDER BY id DESC LIMIT 1`);
    assert.equal(row.event_id, kept ?? sha(raw), `header ${JSON.stringify(header.slice(0, 20))}`);
  }
  await w.settle();
  assert.ok((await w.events()).every((e) => e.status === 'ignored' && e.outcome === 'not_handled'), 'an update naming no subscription is stored and ignored');
});

test('events stored and ignored: unknown kinds, unknown bills and subscriptions (with an ops alert only when money was taken), uncaptured payments', async (t) => {
  const w = await openBilling(t);
  // Not offered since migration 1053; offered again here, as the Platform Console can, because this test is about how billing
  // handles it once bought, not about what is offered (test/final/billing/offered-guards.test.js).
  await w.offer({ addons: ['whatsapp'] });
  const shop = await w.business({ state: '29' });
  await shop.subscribe('t1');
  const s = await shop.sub();

  const send = async (body) => {
    assert.equal((await w.hook(body)).status, 200);
    await w.settle();
    return eventByType(w, body.event);
  };
  let row = await send({ event: 'refund.created', payload: {} });
  assert.deepEqual([row.status, row.outcome], ['ignored', 'not_handled']);

  // Money taken on a subscription no business holds: ops must refund it. A failed charge, or another kind, is no alert.
  row = await send(charged('sub_nobodys'));
  assert.deepEqual([row.status, row.outcome, row.tenant_id], ['ignored', 'unknown_subscription', null]);
  let alerts = await alertsOf(w, 'billing.unknown_subscription_charged');
  assert.equal(alerts.length, 1);
  assert.match(alerts[0].message, /sub_nobodys/);
  await send(charged('sub_nobodys', { status: 'failed' }));
  await send({ ...charged('sub_nobodys'), event: 'subscription.pending' });
  assert.equal((await alertsOf(w, 'billing.unknown_subscription_charged')).length, 1);

  // A charge on this business's subscription whose payment is not captured is not a charge.
  const before = (await shop.payments()).length;
  row = await send(charged(s.provider_subscription_id, { status: 'authorized' }));
  assert.deepEqual([row.status, row.outcome, Number(row.tenant_id)], ['ignored', 'not_handled', shop.tenant.id]);
  row = await send({ ...charged(s.provider_subscription_id), payload: { subscription: { entity: { id: s.provider_subscription_id } } } });
  assert.deepEqual([row.outcome, Number(row.tenant_id)], ['not_handled', shop.tenant.id], 'no payment at all');
  assert.equal((await shop.payments()).length, before, 'no payment recorded');
  row = await send({ event: 'subscription.charged', payload: { payment: { entity: { id: 'pay_x', status: 'captured' } } } });
  assert.deepEqual([row.outcome, row.tenant_id], ['not_handled', null], 'no subscription named');

  // invoice.paid: a subscription's own invoice is subscription.charged's work; a bill nobody holds is an alert when paid.
  const paid = (invoice, status = 'captured') => ({ event: 'invoice.paid', created_at: 1, payload: { invoice: { entity: invoice }, payment: { entity: { id: `pay_${crypto.randomBytes(4).toString('hex')}`, status } } } });
  row = await send(paid({ id: 'inv_sub1', subscription_id: s.provider_subscription_id }));
  assert.deepEqual([row.outcome, row.tenant_id], ['not_handled', null]);
  row = await send(paid({ id: 'inv_nobodys' }, 'failed'));
  assert.equal(row.outcome, 'unknown_bill');
  assert.equal((await alertsOf(w, 'billing.unknown_bill_paid')).length, 0, 'nothing was taken');
  row = await send(paid({ id: 'inv_nobodys2' }));
  assert.equal(row.outcome, 'unknown_bill');
  alerts = await alertsOf(w, 'billing.unknown_bill_paid');
  assert.equal(alerts.length, 1);
  assert.match(alerts[0].message, /inv_nobodys2/);
  row = await send(paid({}));
  assert.equal(row.outcome, 'not_handled', 'a bill with no id');

  // A bill of this business paid with a payment that was not captured grants nothing.
  const res = await shop.api('POST', '/billing/items', { code: 'whatsapp', requestKey: shop.key() });
  assert.equal(res.status, 201, res.text);
  const [bill] = await shop.bills();
  row = await send(paid({ id: bill.provider_invoice_id }, 'failed'));
  assert.deepEqual([row.status, row.outcome, Number(row.tenant_id)], ['ignored', 'not_handled', shop.tenant.id]);
  assert.equal((await shop.bills())[0].status, 'open');
});

test('an event that keeps failing: billing not ready is an ops alert at once; after the last try it fails for good with its own alert', async (t) => {
  const w = await openBilling(t);
  const shop = await w.business({ state: '29' });
  assert.equal((await shop.change('t1')).status, 200);
  await w.sql(`UPDATE billing_settings SET sac = ''`);
  await shop.charge();
  const row = await eventByType(w, 'subscription.charged');
  assert.deepEqual([row.status, row.attempts], ['received', 1], 'waiting for its next try');
  assert.equal((await alertsOf(w, 'billing.not_ready')).length, 1);
  assert.equal((await alertsOf(w, 'billing.webhook_failed')).length, 0, 'not yet failed for good');

  await w.sql(`UPDATE provider_webhook_events SET attempts = 7, last_attempt_at = now() - interval '1 day' WHERE id = $1`, [row.id]);
  await w.billing.webhooks.drain();
  const after = await w.one('SELECT status, attempts FROM provider_webhook_events WHERE id = $1', [row.id]);
  assert.deepEqual([after.status, after.attempts], ['failed', 8], 'the eighth try is the last');
  const failed = await alertsOf(w, 'billing.webhook_failed');
  assert.equal(failed.length, 1);
  assert.equal(Number(failed[0].tenant_id), shop.tenant.id, 'the alert names the business');
  assert.equal((await shop.payments()).length, 0);
});
