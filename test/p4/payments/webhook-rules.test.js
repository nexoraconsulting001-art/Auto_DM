// Payment webhooks (PRD 9.7): what is kept of an event (ids, amounts, statuses and the accounts it names, never more), what
// is refused before anything is stored, how an event is known again, and which business, if any, an event is worked for.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { SIGNATURE_HEADERS, STORE_PROVIDER_PATHS } from '../../../src/contracts/store-routes.js';
import { cleanRazorpayEvent } from '../../../src/modules/payments/webhooks.js';
import { openWorld, raw } from './support.js';

test('an event is cut down to ids, amounts and statuses; anything else, or of the wrong shape, is dropped', () => {
  const body = {
    event: 'payment.captured <script>', account_id: 'acc_Platform01', created_at: 1733000000, contains: ['payment'],
    payload: {
      payment: { entity: { id: 'pay_A1', order_id: 'order_B1', status: 'captured!!', amount: 99900, currency: 'INR-X', method: 'upi', vpa: 'asha@upi', email: 'a@b.example', contact: '+919876543210', fee: 2358, tax: 360, amount_refunded: 100, error_code: 'BAD REQUEST', card: { last4: '1111' } } },
      order: { entity: { id: 'order_B1', status: 'paid', amount: 99900, amount_paid: 99900, receipt: 'secret receipt' } },
      refund: { entity: { id: 'rfnd_C1', payment_id: 'pay_A1', status: 'processed', amount: 5000, notes: { refund: '42', other: 'x' } } },
      transfer: { entity: { id: 'trf_D1', source: 'pay_A1', recipient: 'acc_Seller001', status: 'processed', amount: 97542, amount_reversed: 500 } },
      account: { entity: { id: 'acc_Seller001', status: 'activated', email: 'owner@seller.example' } },
    },
  };
  const clean = cleanRazorpayEvent(body);
  assert.deepEqual(clean, {
    event: 'payment.capturedscript', accountId: 'acc_Platform01', createdAt: 1733000000,
    payment: { id: 'pay_A1', orderId: 'order_B1', status: 'captured', amountPaise: 99900, currency: 'INR', method: 'upi', feePaise: 2358, taxPaise: 360, amountRefundedPaise: 100, errorCode: 'BADREQUEST' },
    order: { id: 'order_B1', status: 'paid', amountPaise: 99900, amountPaidPaise: 99900 },
    refund: { id: 'rfnd_C1', paymentId: 'pay_A1', status: 'processed', amountPaise: 5000, noteRefund: '42' },
    transfer: { id: 'trf_D1', source: 'pay_A1', recipient: 'acc_Seller001', status: 'processed', amountPaise: 97542, amountReversedPaise: 500 },
    account: { id: 'acc_Seller001', status: 'activated' },
    linked: ['acc_Platform01', 'acc_Seller001'],
  });
  assert.doesNotMatch(JSON.stringify(clean), /asha|a@b|9876543210|1111|secret|owner@/);

  const empty = cleanRazorpayEvent({ event: 42, account_id: 'acc 1', created_at: 1.5, payload: 'nothing' });
  assert.deepEqual(empty, { event: '', accountId: null, createdAt: null, payment: null, order: null, refund: null, transfer: null, account: null, linked: [] });
  assert.equal(cleanRazorpayEvent(null).event, '');
  assert.equal(cleanRazorpayEvent({ payload: { payment: { entity: 'pay_A1' }, order: {} } }).payment, null, 'an entity that is not an object is none');

  const odd = cleanRazorpayEvent({
    event: 'e'.repeat(150),
    payload: {
      payment: { entity: { id: 'pay A1', amount: -1, fee: 1.5, status: 's'.repeat(40), error_code: 'E'.repeat(100), method: 'emi' } },
      refund: { entity: { id: 'rfnd_1', notes: { refund: '4x2' } } },
      transfer: { entity: { id: 'trf_1' } },
    },
  });
  assert.equal(odd.event.length, 100);
  assert.deepEqual([odd.payment.id, odd.payment.amountPaise, odd.payment.feePaise, odd.payment.status.length, odd.payment.errorCode.length, odd.payment.method, odd.payment.amountRefundedPaise], [null, null, null, 30, 80, 'other', 0]);
  assert.equal(odd.refund.noteRefund, null, 'a note that is not our refund id is not one');
  assert.equal(cleanRazorpayEvent({ payload: { refund: { entity: { notes: { refund: '1'.repeat(19) } } } } }).refund.noteRefund, null);
  assert.equal(cleanRazorpayEvent({ payload: { refund: { entity: { notes: { refund: 7 } } } } }).refund.noteRefund, '7');
  assert.equal(odd.transfer.amountReversedPaise, 0);
});

test('the accounts an event names are read under the keys Route uses, at any depth up to six, twenty at most', () => {
  const linked = (payload) => cleanRazorpayEvent({ event: 'x', payload }).linked;
  assert.deepEqual(linked({ a: { account: 'acc_One', account_id: 'acc_Two', recipient: 'acc_Three', linked_account: 'acc_Four', linked_account_id: 'acc_Five' } }), ['acc_One', 'acc_Two', 'acc_Three', 'acc_Four', 'acc_Five']);
  assert.deepEqual(linked({ a: { owner: 'acc_Six', account: 'pay_Seven', recipient: 'acc_', account_id: 'acc_Eight!' } }), [], 'other keys, other ids and malformed ids are not accounts');
  assert.deepEqual(linked({ a: { b: [{ account: 'acc_InList' }, { account: 'acc_InList' }] } }), ['acc_InList'], 'in lists, and once');
  let deep = { account: 'acc_Deep' };
  for (let i = 0; i < 6; i++) deep = { inner: deep };
  assert.deepEqual(linked(deep), [], 'deeper than six levels is not read');
  let six = { account: 'acc_Six' };
  for (let i = 0; i < 5; i++) six = { inner: six };
  assert.deepEqual(linked(six), ['acc_Six']);
  const many = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`k${i}`, { account: `acc_N${i}` }]));
  assert.equal(linked(many).length, 20);
});

test('webhooks: refused before anything is stored, known again by their id, and worked for the right business or none', async (t) => {
  const world = await openWorld(t);
  const { shop } = world;
  await shop.payReady();
  const path = STORE_PROVIDER_PATHS.razorpayManaged.path;
  const signed = (body, headers = {}) => raw(world.port, path, { method: 'POST', body, headers: { [SIGNATURE_HEADERS.razorpay]: crypto.createHmac('sha256', world.rzp.webhookSecret).update(body).digest('hex'), ...headers } });
  const rowsNow = async () => (await world.webhookRows()).length;
  const lastRow = async () => (await world.webhookRows()).at(-1);

  await t.test('a bad or missing signature is 401 and an unreadable event is 400; neither is stored', async () => {
    const before = await rowsNow();
    assert.equal((await world.hook('payment.captured', {}, { signature: 'deadbeef' })).status, 401);
    assert.equal((await world.hook('payment.captured', {}, { signature: null })).status, 401);
    assert.equal((await world.hook('payment.captured', {}, { secret: 'another-secret' })).status, 401);
    for (const body of ['not json', '[1,2]', '{"payload":{}}', '{"event":7}', 'null']) assert.equal((await signed(body)).status, 400, body);
    assert.equal(await rowsNow(), before);
  });

  await t.test('the gateway’s event id makes a repeat the same row; without a usable id the bytes are the id', async () => {
    const id = `evt_${crypto.randomBytes(5).toString('hex')}`;
    assert.equal((await world.hook('invoice.paid', {}, { eventId: id })).status, 200);
    assert.equal((await world.hook('invoice.paid', {}, { eventId: id })).status, 200, 'a repeat is answered too');
    await world.settle();
    const same = (await world.webhookRows()).filter((r) => r.event_id === id);
    assert.equal(same.length, 1);
    assert.deepEqual([same[0].status, same[0].outcome, same[0].scope, same[0].event_type], ['ignored', 'not_handled', 'managed', 'invoice.paid']);

    const body = JSON.stringify({ entity: 'event', event: 'invoice.expired', payload: {}, created_at: 1 });
    for (let i = 0; i < 2; i++) assert.equal((await signed(body, { [SIGNATURE_HEADERS.razorpayEventId]: 'not a usable id!' })).status, 200);
    const hashed = (await world.webhookRows()).filter((r) => r.event_type === 'invoice.expired');
    assert.equal(hashed.length, 1, 'the same bytes are the same event');
    assert.equal(hashed[0].event_id, `sha256:${crypto.createHash('sha256').update(body).digest('hex')}`);
  });

  await t.test('each kind of event is worked for the business that owns what it names, or ignored with the reason', async () => {
    const settled = async (event, payload) => {
      assert.equal((await world.hook(event, payload)).status, 200);
      await world.settle();
      return lastRow();
    };
    let row = await settled('payment.captured', { payment: { entity: { id: 'pay_NobodysPay1', order_id: 'order_NobodysOrd1', amount: 100, currency: 'INR', status: 'captured' } } });
    assert.deepEqual([row.status, row.outcome, row.tenant_id], ['ignored', 'unknown_order', null]);
    row = await settled('refund.processed', { refund: { entity: { id: 'rfnd_Nobody1', payment_id: 'pay_NobodysPay1', amount: 100, status: 'processed' } } });
    assert.deepEqual([row.status, row.outcome], ['ignored', 'unknown_order']);
    row = await settled('account.activated', { account: { entity: { id: 'acc_NobodysAcc1', status: 'activated' } } });
    assert.deepEqual([row.status, row.outcome], ['ignored', 'unknown_account']);
    row = await settled('account.activated', { account: { entity: { status: 'activated' } } });
    assert.deepEqual([row.status, row.outcome], ['ignored', 'not_handled']);

    // The business's own linked account: KYC that is already verified is stale; a suspension is processed and stops payment.
    row = await settled('account.activated', { account: { entity: { id: shop.linkedAccount, status: 'activated' } } });
    assert.deepEqual([row.status, row.outcome, row.tenant_id], ['ignored', 'stale', shop.tenant.id]);

    const order = await shop.placeOrder({ totalPaise: 30000 });
    const placed = await shop.start(order.id);
    const gatewayOrderId = placed.gateway.gatewayOrderId;
    // An order.paid naming the order but carrying no payment: the business is known, there is nothing to apply.
    row = await settled('order.paid', { order: { entity: { id: gatewayOrderId, status: 'paid', amount: 30000, amount_paid: 30000 } } });
    assert.deepEqual([row.status, row.outcome, row.tenant_id], ['ignored', 'not_handled', shop.tenant.id]);
    assert.equal((await shop.order(order.id)).payment_status, 'unpaid');
    row = await settled('refund.created', { refund: { entity: { payment_id: 'pay_x', amount: 1 } } });
    assert.equal(row.outcome, 'unknown_order');

    // The capture itself, by its gateway order: processed for this business.
    const { payment } = await world.rzp.post('/pay', { orderId: gatewayOrderId, webhook: false });
    row = await settled('payment.captured', { payment: { entity: payment } });
    assert.deepEqual([row.status, row.outcome, row.tenant_id, row.security], ['processed', 'processed', shop.tenant.id, false]);
    assert.equal((await shop.order(order.id)).payment_status, 'paid');
    // Found by its gateway payment id when the event names no order.
    const { order_id: _dropped, ...noOrder } = payment;
    row = await settled('payment.captured', { payment: { entity: noOrder } });
    assert.deepEqual([row.status, row.tenant_id], ['ignored', shop.tenant.id], 'found by its payment, and stale');

    row = await settled('account.suspended', { account: { entity: { id: shop.linkedAccount, status: 'suspended' } } });
    assert.deepEqual([row.status, row.outcome, row.tenant_id], ['processed', 'processed', shop.tenant.id]);
    assert.equal((await shop.run((p) => p.settings.account())).kycStatus, 'rejected');
  });
});
