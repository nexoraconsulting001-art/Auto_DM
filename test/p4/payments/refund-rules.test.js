// The refund rules on one managed business: what is refused and why, how much can still be refunded and from which payment,
// the order's status at the exact amounts, one refund per key, the seller's transfer taken back (and anything Route took
// beyond the refund held for review), money a shopper paid twice given back first, and who may refund.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { changeOrder } from '../../../src/modules/orders/state.js';
import { openWorld } from './support.js';

const key = () => `rf-${crypto.randomUUID()}`;

test('refunds: refusals, limits, the order at the exact amounts, one per key, transfers taken back, the extra charge first', async (t) => {
  const world = await openWorld(t);
  const { shop } = world;
  await shop.payReady();
  const refund = (orderId, amountPaise, extra = {}) => shop.run((p) => p.refunds.create(orderId, { amountPaise, reason: 'Damaged', idempotencyKey: key(), actor: 'user:1', ...extra }));
  const refused = (promise, code, message) => assert.rejects(promise, (err) => {
    assert.equal(err.code, code);
    if (message) assert.match(err.message, message);
    return true;
  });
  const linesOf = async (orderId) => (await shop.lines(orderId)).map((l) => [l.kind, Number(l.amount_paise)]);
  const simRefunds = async () => (await world.rzp.get('/state')).refunds;

  await t.test('an amount that is not whole positive paise, an unknown order and an unpaid one are refused', async () => {
    const { order } = await shop.paidOrder({ totalPaise: 30000 });
    for (const bad of [0, -100, 1.5, 'abc', null]) {
      await assert.rejects(refund(order.id, bad), (err) => err.code === 'validation_failed' && Boolean(err.fields?.amountPaise), `amount ${bad}`);
    }
    await refused(refund(987654, 100), 'not_found');
    const unpaid = await shop.placeOrder({ totalPaise: 30000 });
    await refused(refund(unpaid.id, 100), 'conflict', /Nothing has been paid/);
    assert.equal((await shop.refunds(order.id)).length, 0);
    assert.equal((await shop.order(order.id)).payment_status, 'paid');
  });

  await t.test('refunded in parts up to exactly what was paid: the order’s status, its lines and the seller’s transfer follow', async () => {
    const { order } = await shop.paidOrder({ totalPaise: 50000 });
    const first = key();
    const part = await refund(order.id, 20000, { idempotencyKey: first });
    assert.deepEqual([part.status, part.amountPaise, part.method, part.reversalStatus, part.reversalPaise], ['processed', 20000, 'gateway', 'reversed', 20000]);
    let now = await shop.order(order.id);
    assert.deepEqual([now.payment_status, Number(now.refunded_paise)], ['partially_refunded', 20000]);
    let [payment] = await shop.payments(order.id);
    assert.deepEqual([Number(payment.refunded_paise), Number(payment.reversed_paise), payment.transfer_status], [20000, 20000, 'created']);
    assert.deepEqual((await linesOf(order.id)).slice(3), [['refund', -20000], ['transfer_reversal', -20000]]);

    // The same key is the same refund; the same key with another amount is refused.
    const again = await refund(order.id, 20000, { idempotencyKey: first });
    assert.equal(again.id, part.id);
    await refused(refund(order.id, 100, { idempotencyKey: first }), 'conflict', /different details/);
    assert.equal((await shop.refunds(order.id)).length, 1);
    assert.equal((await simRefunds()).filter((r) => r.payment_id === payment.gateway_payment_id).length, 1);

    await refused(refund(order.id, 30001), 'validation_failed', /at most ₹300 on this order/);
    const rest = await refund(order.id, 30000);
    assert.equal(rest.status, 'processed');
    now = await shop.order(order.id);
    assert.deepEqual([now.payment_status, Number(now.refunded_paise)], ['refunded', 50000], 'all of it: refunded');
    [payment] = await shop.payments(order.id);
    const transfer = Number(payment.transfer_paise);
    assert.equal(transfer, 50000 - 1180);
    assert.equal(rest.reversalPaise, transfer - 20000, 'what was left on the transfer, not more');
    assert.deepEqual([Number(payment.refunded_paise), Number(payment.reversed_paise), payment.transfer_status], [50000, transfer, 'reversed']);
    await refused(refund(order.id, 1), 'validation_failed', /refunded in full already/);
    assert.equal((await shop.refunds(order.id)).length, 2);
  });

  await t.test('Route taking back more than the refund: the refund is covered, the rest is held for review and the owner and ops told', async () => {
    const { order } = await shop.paidOrder({ totalPaise: 50000 });
    await world.rzp.post('/quirks', { reverseAll: 'whole' });
    try {
      const done = await refund(order.id, 10000);
      assert.deepEqual([done.status, done.reversalStatus, done.reversalPaise], ['processed', 'reversed', 10000], 'the refund is covered up to its amount');
    } finally {
      await world.rzp.post('/quirks', { reverseAll: 'refund' });
    }
    const [payment] = await shop.payments(order.id);
    const transfer = Number(payment.transfer_paise);
    assert.deepEqual([Number(payment.reversed_paise), payment.transfer_status, payment.needs_review], [transfer, 'reversed', true]);
    const alerts = (await shop.alerts('payment.transfer_review')).filter((a) => a.target === `order:${order.id}`);
    assert.deepEqual(alerts.map((a) => a.audience).sort(), ['ops', 'owner']);
    const [gap] = await shop.sql('SELECT * FROM reconciliation_gaps WHERE tenant_id = $1 AND ref = $2', [shop.tenant.id, `payment:${payment.id}`]);
    assert.deepEqual([gap.kind, gap.details.reason, gap.details.refundPaise, gap.details.reversedPaise], ['transfer_failed', 'reversal_excess', 10000, transfer]);
    assert.deepEqual((await linesOf(order.id)).filter(([kind]) => kind === 'transfer_reversal'), [['transfer_reversal', -10000]], 'the statement shows the refund’s part');
    assert.deepEqual([(await shop.order(order.id)).payment_status], ['partially_refunded']);
  });

  await t.test('an order paid in parts: refunded from one payment at a time, online before the door’s cash, which needs a reference', async () => {
    const { order } = await shop.paidOrder({ mode: 'part_advance', totalPaise: 60000, advancePaise: 15000 });
    await shop.run((p) => p.recordCodCollected(order.id));
    const [online, cash] = await shop.payments(order.id);
    assert.deepEqual([online.purpose, cash.purpose], ['advance', 'cod']);

    const first = await refund(order.id, 10000);
    assert.equal(first.paymentId, Number(online.id), 'online first');
    assert.equal(first.method, 'gateway');
    await refused(refund(order.id, 50001), 'validation_failed', /at most ₹500 on this order/);
    await refused(refund(order.id, 45001), 'validation_failed', /paid in parts: refund at most ₹450 at a time/);
    await refused(refund(order.id, 20000), 'validation_failed', /UPI reference/);
    const byHand = await refund(order.id, 20000, { reference: '  UPI-778899  ' });
    assert.deepEqual([byHand.paymentId, byHand.method, byHand.status, byHand.reference, byHand.reversalStatus], [Number(cash.id), 'manual', 'processed', 'UPI-778899', 'none']);
    const named = await refund(order.id, 5000, { paymentId: online.id });
    assert.equal(named.paymentId, Number(online.id));
    await refused(refund(order.id, 100, { paymentId: 99999999 }), 'validation_failed', /isn’t a captured payment of this order/);
    const now = await shop.order(order.id);
    assert.deepEqual([now.payment_status, Number(now.refunded_paise)], ['partially_refunded', 35000]);
    assert.equal((await shop.run((p) => p.refunds.retry(byHand.id, 'user:1'))).status, 'processed', 'a refund paid back by hand is done at once');
    assert.equal(await shop.run((p) => p.refunds.retry(99999999, 'user:1')), null);
    assert.equal((await shop.run((p) => p.refunds.retry(first.id, 'user:1'))).status, 'processed', 'a processed refund is done');
  });

  await t.test('money a shopper paid twice is given back first and never touches the sale; a return refunds the sale', async () => {
    const order = await shop.placeOrder({ totalPaise: 40000 });
    const placed = await shop.start(order.id);
    const gatewayOrderId = placed.gateway.gatewayOrderId;
    const authorised = await world.rzp.post('/pay', { orderId: gatewayOrderId, outcome: 'authorized' });
    await world.settle();
    const sale = await world.rzp.post('/pay', { orderId: gatewayOrderId, outcome: 'captured' });
    await world.settle();
    await world.rzp.post('/capture', { paymentId: authorised.payment.id });
    await world.settle();
    const dup = (await shop.payments(order.id)).find((p) => p.purpose === 'duplicate');
    assert.ok(dup, 'the extra charge is its own row');
    assert.equal(dup.needs_review, true);

    const half = await refund(order.id, 20000);
    assert.deepEqual([half.paymentId, half.reversalStatus], [Number(dup.id), 'none'], 'the extra charge first, and nothing is taken from the seller');
    let row = (await shop.payments(order.id)).find((p) => p.id === dup.id);
    assert.deepEqual([Number(row.refunded_paise), row.needs_review], [20000, true], 'still held while part of it is owed');
    await refund(order.id, 20000);
    row = (await shop.payments(order.id)).find((p) => p.id === dup.id);
    assert.deepEqual([Number(row.refunded_paise), row.needs_review], [40000, false], 'given back whole: nothing left to look at');
    let now = await shop.order(order.id);
    assert.deepEqual([now.payment_status, Number(now.refunded_paise)], ['paid', 0], 'the sale is as it was');
    assert.equal((await linesOf(order.id)).some(([kind]) => kind === 'refund'), false, 'no refund on the seller’s statement');
    const salePayment = (await shop.payments(order.id)).find((p) => p.gateway_payment_id === sale.payment.id);
    assert.equal(Number(salePayment.reversed_paise), 0);

    // A second duplicate, and a return: the return refunds the goods' money, not the extra charge.
    const [extraRow] = await shop.sql(
      `INSERT INTO payments (tenant_id, order_id, purpose, provider, mode, account_ref, amount_paise, gateway_order_id, gateway_payment_id, status, needs_review, captured_at)
       VALUES ($1, $2, 'duplicate', 'razorpay', 'managed', $3, 5000, $4, $5, 'captured', true, now()) RETURNING id`,
      [shop.tenant.id, order.id, salePayment.account_ref, gatewayOrderId, `pay_${crypto.randomBytes(7).toString('hex')}`],
    );
    const forReturn = await refund(order.id, 4000, { returnId: 1 });
    assert.equal(forReturn.paymentId, Number(salePayment.id), 'a return gives back the goods’ money');
    now = await shop.order(order.id);
    assert.deepEqual([now.payment_status, Number(now.refunded_paise)], ['partially_refunded', 4000]);
    assert.notEqual(forReturn.paymentId, Number(extraRow.id));
  });

  await t.test('only the owner refunds through the API’s door, and a person’s refund is theirs in the log', async () => {
    const { order } = await shop.paidOrder({ totalPaise: 30000 });
    const manager = await shop.member('manager', '9000000077');
    await refused(shop.run((p) => p.refunds.createByOwner(order.id, { amountPaise: 1000, reason: 'x', idempotencyKey: key() }, { id: manager.user.id })), 'forbidden');
    await refused(shop.run((p) => p.refunds.createByOwner(order.id, { amountPaise: 1000, reason: 'x', idempotencyKey: key() }, { id: 99999999 })), 'forbidden');
    assert.equal((await shop.refunds(order.id)).length, 0);
    const [owner] = await shop.sql(`SELECT id FROM users WHERE tenant_id = $1 AND role = 'owner'`, [shop.tenant.id]);
    const made = await shop.run((p) => p.refunds.createByOwner(order.id, { amountPaise: 1000, reason: 'Late', idempotencyKey: key(), password: 'never-kept' }, { id: owner.id }));
    assert.equal(made.status, 'processed');
    const [row] = await shop.refunds(order.id);
    assert.equal(row.requested_by, `user:${owner.id}`);
    assert.equal(row.reason, 'Late');
  });

  await t.test('a refund of a cancelled cash order and an order whose payment is still with the gateway are refused', async () => {
    const order = await shop.placeOrder({ totalPaise: 30000 });
    await shop.start(order.id);
    await shop.inTenant(() => world.db.tx((tx) => changeOrder(tx, order.id, { fulfilment: 'cancelled', cancelReason: 'seller', actor: 'user:1' })));
    await refused(refund(order.id, 100), 'conflict', /Nothing has been paid/);
  });
});
