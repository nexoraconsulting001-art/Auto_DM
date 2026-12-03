// R10-PAY M7: what Route took back from the seller's transfer for a refund is what Razorpay reports, read from the transfer
// itself when the refund's answer does not carry it, never assumed to be the refund's amount; and the seller balance
// ledger follows that figure.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openWorld, refundBody } from '../../p4/payments/support.js';

const entries = (shop) => shop.sql('SELECT kind, amount_paise, ref FROM seller_balance_entries WHERE tenant_id = $1 ORDER BY id', [shop.tenant.id]);

test('M7: a refund answer with no reversal: the transfer is read and its pro-rated reversal is recorded, with the shortfall on the balance', async (t) => {
  const world = await openWorld(t);
  const { shop } = world;
  await shop.payReady();
  const { order } = await shop.paidOrder({ totalPaise: 100000 });
  await world.rzp.post('/quirks', { reversalInAnswer: false, reverseAll: 'prorata' });
  const res = await shop.api('POST', `/orders/${order.id}/refunds`, refundBody(30000));
  assert.equal(res.json.status, 'processed', res.text);

  const [refund] = await shop.refunds(order.id);
  // Route took back the transfer's share of the refund: 30000 * 97640 / 100000.
  assert.deepEqual([refund.reversal_status, Number(refund.reversal_paise)], ['reversed', 29292]);
  const [payment] = await shop.payments(order.id);
  assert.equal(Number(payment.reversed_paise), 29292);
  assert.equal(payment.needs_review, false);
  assert.deepEqual((await shop.lines(order.id)).filter((l) => l.kind === 'transfer_reversal').map((l) => Number(l.amount_paise)), [-29292]);
  assert.deepEqual((await entries(shop)).map((e) => [e.kind, Number(e.amount_paise), e.ref]), [['refund_shortfall', -708, `refund:${refund.id}`]]);
});

test('M7: the transfer read fails after the refund: the payments check reads it again and records the reversal', async (t) => {
  const world = await openWorld(t);
  const { shop } = world;
  await shop.payReady();
  const { order } = await shop.paidOrder({ totalPaise: 100000 });
  await world.rzp.post('/quirks', { reversalInAnswer: false });
  await world.rzp.fault({ kind: 'server_error', times: 'forever', match: { method: 'GET', path: '/v1/transfers/*' } });
  const res = await shop.api('POST', `/orders/${order.id}/refunds`, refundBody(30000));
  assert.equal(res.json.status, 'processed', res.text);
  let [refund] = await shop.refunds(order.id);
  assert.equal(refund.reversal_status, 'pending');
  await world.rzp.delete('/faults');

  await world.age(3 * 60_000);
  await world.ctx.payments.reconcile.pendingCheck();
  [refund] = await shop.refunds(order.id);
  assert.deepEqual([refund.reversal_status, Number(refund.reversal_paise)], ['reversed', 30000]);
  const [payment] = await shop.payments(order.id);
  assert.equal(Number(payment.reversed_paise), 30000);
  assert.deepEqual(await entries(shop), [], 'all of the refund came back: nothing owed');
});

test('M7: Route takes back more than the refund: the whole reversal is recorded and held for review, never capped', async (t) => {
  const world = await openWorld(t);
  const { shop } = world;
  await shop.payReady();
  const { order } = await shop.paidOrder({ totalPaise: 100000 });
  await world.rzp.post('/quirks', { reverseAll: 'whole' });
  const res = await shop.api('POST', `/orders/${order.id}/refunds`, refundBody(30000));
  assert.equal(res.json.status, 'processed', res.text);

  const [refund] = await shop.refunds(order.id);
  assert.deepEqual([refund.reversal_status, Number(refund.reversal_paise)], ['reversed', 30000], 'the refund is covered in full');
  const [payment] = await shop.payments(order.id);
  assert.equal(Number(payment.reversed_paise), 97640, 'what Route took, not the refund amount');
  assert.equal(payment.needs_review, true);
  const transfer = (await world.rzp.get('/state')).transfers.find((x) => x.source === payment.gateway_payment_id);
  assert.equal(transfer.amount_reversed, Number(payment.reversed_paise));
  const alerts = await shop.alerts('payment.transfer_review');
  assert.ok(alerts.some((a) => a.audience === 'ops' && a.severity === 'critical'));
  const gaps = await shop.sql(`SELECT kind FROM reconciliation_gaps WHERE tenant_id = $1 AND ref = $2`, [shop.tenant.id, `payment:${payment.id}`]);
  assert.ok(gaps.length >= 1);
  assert.deepEqual(await entries(shop), [], 'no shortfall is invented for the refund');
});
