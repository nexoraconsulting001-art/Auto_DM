// R10-PAY M1: a refund is made at Razorpay once whatever Razorpay does with X-Refund-Idempotency. Before a refund is asked
// for, the payment's refunds are looked up by the refund's own note and one found is used; a lost answer is never asked
// again blindly; and a second Razorpay refund for one refund of ours is a critical ops alert, never booked on the seller.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openWorld, refundBody } from '../../p4/payments/support.js';

const entries = (shop) => shop.sql('SELECT kind, amount_paise, ref FROM seller_balance_entries WHERE tenant_id = $1 ORDER BY id', [shop.tenant.id]);

/** A refund made straight at the simulator, as a second ask Razorpay did not tie to the first would make one. */
async function refundAtGateway(world, gatewayPaymentId, amount, notes) {
  const res = await fetch(`${world.rzp.url}/v1/payments/${gatewayPaymentId}/refund`, {
    method: 'POST',
    headers: { authorization: `Basic ${Buffer.from(`${world.rzp.keyId}:${world.rzp.keySecret}`).toString('base64')}`, 'content-type': 'application/json' },
    body: JSON.stringify({ amount, reverse_all: true, notes }),
  });
  assert.equal(res.status, 200, await res.clone().text());
  return res.json();
}

test('M1: with the idempotency header ignored, a refund whose answer is lost is made once and found by its note', async (t) => {
  const world = await openWorld(t);
  const { shop } = world;
  await shop.payReady();
  const { order } = await shop.paidOrder({ totalPaise: 100000 });
  await world.rzp.post('/quirks', { refundIdempotency: false });
  // The gateway makes the refund, and its answer is lost on the way back.
  await world.rzp.fault({ kind: 'partial', then: 'timeout', times: 1, match: { method: 'POST', path: '/v1/payments/*/refund' } });
  const res = await shop.api('POST', `/orders/${order.id}/refunds`, refundBody(30000));
  assert.ok(res.status < 300, res.text);
  await world.rzp.delete('/faults');

  // The sweep asks about it again.
  await shop.run((p) => p.refunds.submit(Number(res.json.id)));
  const made = (await world.rzp.get('/state')).refunds;
  assert.equal(made.length, 1, 'one refund at the gateway, not one per ask');
  const [refund] = await shop.refunds(order.id);
  assert.equal(refund.status, 'processed');
  assert.equal(refund.gateway_refund_id, made[0].id);
  assert.equal(Number((await shop.order(order.id)).refunded_paise), 30000);
  assert.ok((await world.rzp.calls({ method: 'GET', path: '/v1/payments/*/refunds' })).length >= 1, 'looked up before it was asked for');
});

test('M1: two gateway refunds carrying one refund of ours: one is ours, the other is a critical ops alert, nothing asked again', async (t) => {
  const world = await openWorld(t);
  const { shop } = world;
  await shop.payReady();
  const { order } = await shop.paidOrder({ totalPaise: 100000 });
  // The first ask never reaches the gateway: the refund waits as requested.
  await world.rzp.fault({ kind: 'timeout', times: 3, match: { method: 'POST', path: '/v1/payments/*/refund' } });
  const res = await shop.api('POST', `/orders/${order.id}/refunds`, refundBody(30000));
  assert.ok(res.status < 300, res.text);
  await world.rzp.delete('/faults');
  const [payment] = await shop.payments(order.id);
  // Two refunds at the gateway name it: asks Razorpay did not tie together.
  await refundAtGateway(world, payment.gateway_payment_id, 30000, { refund: String(res.json.id) });
  await refundAtGateway(world, payment.gateway_payment_id, 30000, { refund: String(res.json.id) });

  const posts = async () => (await world.rzp.calls({ method: 'POST', path: '/v1/payments/*/refund' })).length;
  const before = await posts();
  await shop.run((p) => p.refunds.submit(Number(res.json.id)));
  assert.equal(await posts(), before, 'a refund already at the gateway is never asked for again');
  assert.equal((await world.rzp.get('/state')).refunds.length, 2);
  const rows = await shop.refunds(order.id);
  assert.equal(rows.length, 1, 'the second gateway refund is not booked as one of ours');
  assert.equal(rows[0].status, 'processed');
  assert.equal(Number((await shop.order(order.id)).refunded_paise), 30000);
  const alerts = await shop.alerts('refund.duplicate');
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].severity, 'critical');
  assert.equal(alerts[0].audience, 'ops');
  const gaps = await shop.sql(`SELECT kind, details FROM reconciliation_gaps WHERE tenant_id = $1 AND details->>'reason' = 'duplicate'`, [shop.tenant.id]);
  assert.equal(gaps.length, 1);
});

test('M1: a refund webhook for a second gateway refund of an already processed refund is an alert, never recorded on the seller', async (t) => {
  const world = await openWorld(t);
  const { shop } = world;
  await shop.payReady();
  const { order } = await shop.paidOrder({ totalPaise: 100000 });
  const res = await shop.api('POST', `/orders/${order.id}/refunds`, refundBody(30000));
  assert.equal(res.json.status, 'processed', res.text);
  const [payment] = await shop.payments(order.id);
  const ledgerBefore = await entries(shop);

  const outcome = await shop.run((p) => p.refunds.applyGatewayRefund({
    paymentId: Number(payment.id), refund: { id: 'rfnd_second000001', paymentId: payment.gateway_payment_id, amountPaise: 30000, status: 'processed', noteRefund: String(res.json.id) }, type: 'refund.processed',
  }));
  assert.equal(outcome, 'refund_duplicate');
  assert.equal((await shop.refunds(order.id)).length, 1, 'no "refunded at the gateway" row');
  const after = await shop.order(order.id);
  assert.equal(Number(after.refunded_paise), 30000);
  assert.equal(after.payment_status, 'partially_refunded');
  assert.deepEqual(await entries(shop), ledgerBefore, 'nothing posted to the seller balance');
  const alerts = await shop.alerts('refund.duplicate');
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].severity, 'critical');
  // The same event again is still not booked, and alerts once.
  await shop.run((p) => p.refunds.applyGatewayRefund({
    paymentId: Number(payment.id), refund: { id: 'rfnd_second000001', paymentId: payment.gateway_payment_id, amountPaise: 30000, status: 'processed', noteRefund: String(res.json.id) }, type: 'refund.processed',
  }));
  assert.equal((await shop.refunds(order.id)).length, 1);
  assert.equal((await shop.alerts('refund.duplicate')).length, 1);
});
