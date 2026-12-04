// R10-PAY M2: a captured payment whose gateway fee is not given is not read as a fee of 0. In managed mode the seller's
// Route transfer is held (with an ops alert) and the payment is read again until the fee is known; the transfer is then
// the sale less that fee, never the gross.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openWorld } from '../../p4/payments/support.js';

const simTransfers = async (world, payment) => (await world.rzp.get('/state')).transfers.filter((x) => x.source === payment.gateway_payment_id);

test('M2: a managed capture with no fee holds the transfer until the fee is read, then sends the sale less the fee', async (t) => {
  const world = await openWorld(t);
  const { shop } = world;
  await shop.payReady();
  const order = await shop.placeOrder({ totalPaise: 100000 });
  const placed = await shop.start(order.id);
  await world.rzp.post('/pay', { orderId: placed.gateway.gatewayOrderId, noFee: true });
  await world.settle();

  let [payment] = await shop.payments(order.id);
  assert.equal(payment.status, 'captured');
  assert.equal((await shop.order(order.id)).payment_status, 'paid', 'the order is paid: only the payout waits');
  assert.equal(payment.fee_unknown, true);
  assert.equal((await simTransfers(world, payment)).length, 0, 'nothing is sent to the seller at the gross amount');
  assert.equal(payment.transfer_id, null);
  const alerts = await shop.alerts('payment.fee_unknown');
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].audience, 'ops');

  // The payments check reads the payment again: still no fee, still held.
  await world.age(3 * 60_000);
  await world.ctx.payments.reconcile.pendingCheck();
  [payment] = await shop.payments(order.id);
  assert.equal((await simTransfers(world, payment)).length, 0);
  assert.equal((await shop.alerts('payment.fee_unknown')).length, 1, 'one alert, not one per check');

  // The gateway has worked out its fee: the next check sends the sale less it.
  await world.rzp.post('/payments/fee', { paymentId: payment.gateway_payment_id });
  await world.age(3 * 60_000);
  await world.ctx.payments.reconcile.pendingCheck();
  [payment] = await shop.payments(order.id);
  assert.equal(payment.fee_unknown, false);
  assert.deepEqual([Number(payment.fee_paise), Number(payment.fee_tax_paise)], [2000, 360]);
  assert.equal(Number(payment.transfer_paise), 97640);
  const sent = await simTransfers(world, payment);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].amount, 97640, 'the sale less the fee and its GST');
  assert.equal(payment.transfer_id, sent[0].id);
  const lines = (await shop.lines(order.id)).map((l) => [l.kind, Number(l.amount_paise)]);
  assert.deepEqual(lines, [['sale', 100000], ['gateway_fee', -2000], ['gateway_fee_tax', -360]]);
});

test('M2: a later event for the same payment that carries the fee fills it in and releases the transfer', async (t) => {
  const world = await openWorld(t);
  const { shop } = world;
  await shop.payReady();
  const order = await shop.placeOrder({ totalPaise: 50000 });
  const placed = await shop.start(order.id);
  const { payment: gp } = await world.rzp.post('/pay', { orderId: placed.gateway.gatewayOrderId, noFee: true });
  await world.settle();
  let [payment] = await shop.payments(order.id);
  assert.equal((await simTransfers(world, payment)).length, 0);

  const { payment: withFee } = await world.rzp.post('/payments/fee', { paymentId: gp.id });
  await world.hook('payment.captured', { payment: { entity: withFee } });
  await world.settle();
  [payment] = await shop.payments(order.id);
  assert.equal(payment.fee_unknown, false);
  assert.equal(Number(payment.transfer_paise), 50000 - 1180);
  assert.deepEqual((await simTransfers(world, payment)).map((x) => x.amount), [50000 - 1180]);
});
