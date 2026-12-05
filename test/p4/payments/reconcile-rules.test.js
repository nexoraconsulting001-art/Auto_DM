// The payments check and the daily match (PRD 9.7) case by case: which of a gateway order's payments is applied, and what
// the daily match repairs or flags for each way our books and the gateway's can differ, once a day and told to ops.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openWorld } from './support.js';

test('the payments check and the daily match: what is applied, repaired and flagged', async (t) => {
  const world = await openWorld(t);
  const { shop } = world;
  await shop.payReady();
  const check = (paymentId) => shop.run((p) => p.reconcile.checkPayment(paymentId));
  const daily = () => shop.run((p) => p.reconcile.reconcileBusiness());
  const gapsFor = (ref) => shop.sql('SELECT kind, details FROM reconciliation_gaps WHERE tenant_id = $1 AND ref = $2 ORDER BY id', [shop.tenant.id, ref]);
  const setPayment = (id, sql, params = []) => shop.sql(`UPDATE payments SET ${sql} WHERE tenant_id = $1 AND id = $2`, [shop.tenant.id, id, ...params]);

  await t.test('the check applies the furthest along of a gateway order’s payments: captured, then authorised, then failed', async () => {
    assert.equal(await check(99999999), 'unknown_order');
    const order = await shop.placeOrder({ totalPaise: 40000 });
    const { paymentId, gateway } = await shop.start(order.id);
    assert.equal(await check(paymentId), 'nothing', 'no attempt yet');

    await world.rzp.post('/pay', { orderId: gateway.gatewayOrderId, outcome: 'failed', webhook: false });
    assert.equal(await check(paymentId), 'processed');
    assert.equal((await shop.payments(order.id))[0].status, 'failed');
    const authorised = await world.rzp.post('/pay', { orderId: gateway.gatewayOrderId, outcome: 'authorized', webhook: false });
    assert.equal(await check(paymentId), 'processed', 'authorised outranks failed');
    let [row] = await shop.payments(order.id);
    assert.deepEqual([row.status, row.gateway_payment_id], ['authorized', authorised.payment.id]);
    assert.equal(await check(paymentId), 'stale', 'asked again: nothing new');

    const captured = await world.rzp.post('/pay', { orderId: gateway.gatewayOrderId, outcome: 'captured', webhook: false });
    assert.equal(await check(paymentId), 'processed', 'captured outranks both');
    [row] = await shop.payments(order.id);
    assert.deepEqual([row.status, row.gateway_payment_id], ['captured', captured.payment.id]);
    assert.equal((await shop.order(order.id)).payment_status, 'paid');
  });

  await t.test('the daily match: a clean payment is checked and leaves nothing to look at', async () => {
    const { order } = await shop.paidOrder({ totalPaise: 30000 });
    const [payment] = await shop.payments(order.id);
    const result = await daily();
    assert.ok(result.checked >= 2, 'every capture of the last three days is checked');
    assert.deepEqual(await gapsFor(`payment:${payment.id}`), []);
    // A statement line lost is written back, and counted as repaired.
    await shop.sql(`DELETE FROM settlement_lines WHERE tenant_id = $1 AND ref = $2 AND kind = 'sale'`, [shop.tenant.id, `payment:${payment.id}`]);
    const again = await daily();
    assert.ok(again.repaired >= 1);
    assert.deepEqual((await shop.lines(order.id)).filter((l) => l.kind === 'sale').map((l) => Number(l.amount_paise)), [30000]);
  });

  await t.test('the daily match flags each way the books and the gateway differ, once a day, and tells ops how many', async () => {
    const amount = (await shop.paidOrder({ totalPaise: 30000 })).order;
    const refunded = (await shop.paidOrder({ totalPaise: 30000 })).order;
    const fee = (await shop.paidOrder({ totalPaise: 30000 })).order;
    const missing = (await shop.paidOrder({ totalPaise: 30000 })).order;
    const failedTransfer = (await shop.paidOrder({ totalPaise: 30000 })).order;
    const [a] = await shop.payments(amount.id);
    const [r] = await shop.payments(refunded.id);
    const [f] = await shop.payments(fee.id);
    const [m] = await shop.payments(missing.id);
    const [x] = await shop.payments(failedTransfer.id);
    await setPayment(a.id, 'amount_paise = $3', [29999]);
    await setPayment(r.id, 'refunded_paise = $3', [500]);
    await setPayment(f.id, 'fee_paise = fee_paise + 1');
    await setPayment(m.id, 'gateway_payment_id = $3', ['pay_NotAtTheGateway1']);
    await shop.run((p) => p.applyTransfer({ paymentId: x.id, transfer: { id: x.transfer_id }, type: 'transfer.failed' }));
    const before = (await shop.alerts('payment.reconciliation')).length;

    const result = await daily();
    assert.equal(result.gaps, 4, 'the failed transfer was flagged when it failed: not again');
    assert.deepEqual(await gapsFor(`payment:${a.id}`), [{ kind: 'amount_mismatch', details: { expectedPaise: 29999, gatewayPaise: 30000, gatewayStatus: 'captured' } }]);
    assert.deepEqual(await gapsFor(`payment:${r.id}`), [{ kind: 'refund_mismatch', details: { oursPaise: 500, gatewayPaise: 0 } }]);
    const feeOurs = Number(f.fee_paise) + Number(f.fee_tax_paise);
    assert.deepEqual(await gapsFor(`payment:${f.id}`), [{ kind: 'amount_mismatch', details: { reason: 'fee', oursPaise: feeOurs + 1, gatewayPaise: feeOurs } }]);
    const [lost] = await gapsFor(`payment:${m.id}`);
    assert.equal(lost.kind, 'payment_missing');
    const failed = await gapsFor(`payment:${x.id}`);
    assert.ok(failed.some((g) => g.kind === 'transfer_failed' && g.details.transfer === 'failed'));
    const alerts = await shop.alerts('payment.reconciliation');
    assert.equal(alerts.length, before + 1);
    assert.equal(alerts.at(-1).audience, 'ops');
    assert.equal(alerts.at(-1).message, 'The daily payment match found 4 things to check.');

    // The same day again: nothing new, no new alert.
    const repeat = await daily();
    assert.equal(repeat.gaps, 0);
    assert.equal((await shop.alerts('payment.reconciliation')).length, before + 1);
    for (const [id, sql, params] of [[a.id, 'amount_paise = $3', [30000]], [r.id, 'refunded_paise = $3', [0]], [f.id, 'fee_paise = fee_paise - 1'], [m.id, 'gateway_payment_id = $3', [m.gateway_payment_id]]]) await setPayment(id, sql, params ?? []);
  });

  await t.test('a fee the gateway reported after the capture is filled in by the daily match, and the transfer is worked out from it', async () => {
    const order = await shop.placeOrder({ totalPaise: 50000 });
    const placed = await shop.start(order.id);
    const { payment } = await world.rzp.post('/pay', { orderId: placed.gateway.gatewayOrderId, noFee: true });
    await world.settle();
    let [row] = await shop.payments(order.id);
    assert.deepEqual([row.fee_unknown, row.transfer_id], [true, null]);
    await daily();
    [row] = await shop.payments(order.id);
    assert.equal(row.fee_unknown, true, 'still not reported: still unknown');
    await world.rzp.post('/payments/fee', { paymentId: payment.id });
    const result = await daily();
    assert.ok(result.repaired >= 1);
    [row] = await shop.payments(order.id);
    assert.deepEqual([row.fee_unknown, Number(row.fee_paise) + Number(row.fee_tax_paise), Number(row.transfer_paise)], [false, 1180, 48820]);
    assert.deepEqual(await gapsFor(`payment:${row.id}`).then((g) => g.filter((x) => x.details.reason === 'fee')), [], 'a fee filled in is not a mismatch');
  });

  await t.test('a day on: a transfer that never arrived is flagged, and one gap is told in the singular', async () => {
    const { order } = await shop.paidOrder({ totalPaise: 20000 });
    const [payment] = await shop.payments(order.id);
    assert.equal(payment.transfer_status, 'created');
    await shop.sql(`DELETE FROM reconciliation_gaps WHERE tenant_id = $1`, [shop.tenant.id]);
    await world.age(25 * 3_600_000);
    const result = await daily();
    const gap = await gapsFor(`payment:${payment.id}`);
    assert.deepEqual(gap, [{ kind: 'transfer_missing', details: { transfer: 'created' } }]);
    assert.ok(result.gaps >= 1);
    // Only one new thing: the alert says so in the singular.
    await shop.sql(`DELETE FROM reconciliation_gaps WHERE tenant_id = $1 AND ref = $2`, [shop.tenant.id, `payment:${payment.id}`]);
    await shop.sql(`DELETE FROM alerts WHERE tenant_id = $1 AND kind = 'payment.reconciliation'`, [shop.tenant.id]);
    const one = await daily();
    assert.equal(one.gaps, 1);
    assert.equal((await shop.alerts('payment.reconciliation')).at(-1).message, 'The daily payment match found 1 thing to check.');
  });
});
