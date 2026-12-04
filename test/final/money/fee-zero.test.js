// PROVISIONAL (R10-PAY decision, 2026-12-04, user to confirm): a managed capture whose gateway fee is reported as exactly 0
// is treated like one with no fee (R10-PAY M2): the payment is read again, the seller's Route transfer is held with the
// fee_unknown ops alert, and once the gateway reports its fee the transfer is the sale less that fee, never the gross.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openWorld } from '../../p4/payments/support.js';

const simTransfers = async (world, payment) => (await world.rzp.get('/state')).transfers.filter((x) => x.source === payment.gateway_payment_id);

test('R10-PAY: a managed capture with a fee of 0 holds the transfer like an unknown fee, then sends the sale less the fee', async (t) => {
  const world = await openWorld(t);
  const { shop } = world;
  await shop.payReady();
  const order = await shop.placeOrder({ totalPaise: 100000 });
  const placed = await shop.start(order.id);
  const { payment: gp } = await world.rzp.post('/pay', { orderId: placed.gateway.gatewayOrderId, zeroFee: true });
  assert.deepEqual([gp.fee, gp.tax], [0, 0], 'the gateway says 0');
  await world.settle();

  let [payment] = await shop.payments(order.id);
  assert.equal(payment.status, 'captured');
  assert.equal((await shop.order(order.id)).payment_status, 'paid', 'the order is paid: only the payout waits');
  assert.equal(payment.fee_unknown, true, 'a fee of 0 is not taken as the fee');
  assert.equal(Number(payment.transfer_paise), 0);
  assert.equal((await simTransfers(world, payment)).length, 0, 'nothing is sent to the seller at the gross amount');
  const alerts = await shop.alerts('payment.fee_unknown');
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].audience, 'ops');
  const fetches = (await world.rzp.get('/calls')).calls.filter((c) => c.method === 'GET' && c.path === `/v1/payments/${gp.id}`);
  assert.ok(fetches.length >= 1, 'the payment was read again for its fee');

  // Read again by the payments check: still 0, still held, one alert.
  await world.age(3 * 60_000);
  await world.ctx.payments.reconcile.pendingCheck();
  [payment] = await shop.payments(order.id);
  assert.equal(payment.fee_unknown, true);
  assert.equal((await simTransfers(world, payment)).length, 0);
  assert.equal((await shop.alerts('payment.fee_unknown')).length, 1, 'one alert, not one per check');

  // The gateway reports its fee: the next check sends the sale less it.
  await world.rzp.post('/payments/fee', { paymentId: gp.id });
  await world.age(3 * 60_000);
  await world.ctx.payments.reconcile.pendingCheck();
  [payment] = await shop.payments(order.id);
  assert.equal(payment.fee_unknown, false);
  assert.deepEqual([Number(payment.fee_paise), Number(payment.fee_tax_paise)], [2000, 360]);
  const sent = await simTransfers(world, payment);
  assert.deepEqual(sent.map((x) => x.amount), [97640], 'the sale less the fee and its GST, once');
});

test('R10-PAY: a later event reporting the fee as 0 again does not release the held transfer', async (t) => {
  const world = await openWorld(t);
  const { shop } = world;
  await shop.payReady();
  const order = await shop.placeOrder({ totalPaise: 50000 });
  const placed = await shop.start(order.id);
  const { payment: gp } = await world.rzp.post('/pay', { orderId: placed.gateway.gatewayOrderId, zeroFee: true });
  await world.settle();
  await world.hook('payment.captured', { payment: { entity: gp } });
  await world.settle();
  let [payment] = await shop.payments(order.id);
  assert.equal(payment.fee_unknown, true);
  assert.equal((await simTransfers(world, payment)).length, 0);

  const { payment: withFee } = await world.rzp.post('/payments/fee', { paymentId: gp.id });
  await world.hook('payment.captured', { payment: { entity: withFee } });
  await world.settle();
  [payment] = await shop.payments(order.id);
  assert.equal(payment.fee_unknown, false);
  assert.deepEqual((await simTransfers(world, payment)).map((x) => x.amount), [50000 - 1180]);
});
