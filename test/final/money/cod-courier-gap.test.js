// R7-MONEY-4 (M-7, part 1) and R7-MONEY-4b (PROVISIONAL, coordinator's recommended option, user to confirm): a courier
// charge on Bhava's account taken "from the payout" for an order with no managed online payment has no Route transfer to
// be taken from, and must never be silently untaken. On a cash-on-delivery order of a seller on managed payments it is a
// debit on the seller's balance (taken from its later transfers; see cod-courier-balance.test.js) and the ops gap for it is
// closed. Anything else with nothing to take it from (the seller's own payment account) stays a reconciliation gap for
// ops, raised when it is booked and found again by the payments check.
// Contract change (R7-MONEY-4b, directed by the coordinator's provisional decision): the COD case used to be a gap only,
// "until the COD money path is decided"; it is now on the balance. Same strength: still never untaken, found by the check.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openWorld } from '../../p4/payments/support.js';

const gapsFor = (shop, ref) => shop.sql(`SELECT kind, details, status FROM reconciliation_gaps WHERE tenant_id = $1 AND ref = $2 ORDER BY id`, [shop.tenant.id, ref]);
const onBalance = (shop, ref) => shop.sql(`SELECT kind, amount_paise, order_id FROM seller_balance_entries WHERE tenant_id = $1 AND ref = $2`, [shop.tenant.id, ref]);
const charge = (shop, order, paise, ref, at = 'now()') =>
  shop.sql(`INSERT INTO settlement_lines (tenant_id, order_id, kind, amount_paise, ref, occurred_at) VALUES ($1, $2, 'shipping_charge', $3, $4, ${at})`, [shop.tenant.id, order.id, -paise, ref]);

test('M-7 / R7-MONEY-4b: a courier charge on a cash-on-delivery order goes on the seller balance once, and its ops gap is closed', async (t) => {
  const world = await openWorld(t);
  const { shop } = world;
  await shop.payReady();
  const order = await shop.placeOrder({ mode: 'cod', totalPaise: 80000 });
  await charge(shop, order, 7000, 'shipment:cod-1');
  // A gap already raised for it (before this was built, or on an earlier day).
  await shop.sql(`INSERT INTO reconciliation_gaps (tenant_id, day, kind, ref, details) VALUES ($1, current_date - 1, 'settlement_missing', 'shipment:cod-1', $2::jsonb)`,
    [shop.tenant.id, JSON.stringify({ reason: 'shipping_uncollected', amountPaise: 7000, noOnlinePayment: true })]);

  assert.deepEqual(await shop.run((p) => p.takeShipping(order.id)), [{ ref: 'shipment:cod-1', amountPaise: 7000, onBalance: true }]);
  const posted = await onBalance(shop, 'shipment:cod-1');
  assert.deepEqual(posted.map((e) => [e.kind, Number(e.amount_paise), Number(e.order_id)]), [['cod_courier_charge', -7000, order.id]], 'owed by the seller');
  const gaps = await gapsFor(shop, 'shipment:cod-1');
  assert.deepEqual(gaps.map((g) => [g.kind, g.details.reason, g.status]), [['settlement_missing', 'shipping_uncollected', 'resolved']], 'the gap is closed, no new one');

  // Asked again (the shipment's retry, the payments check): nothing more.
  assert.deepEqual(await shop.run((p) => p.takeShipping(order.id)), []);
  assert.equal((await onBalance(shop, 'shipment:cod-1')).length, 1);

  // The payments check finds such a charge on its own too (here: one booked with no take attempt).
  const other = await shop.placeOrder({ mode: 'cod', totalPaise: 60000 });
  await charge(shop, other, 5000, 'shipment:cod-2', `now() - interval '1 hour'`);
  await world.ctx.payments.reconcile.pendingCheck();
  assert.deepEqual((await onBalance(shop, 'shipment:cod-2')).map((e) => Number(e.amount_paise)), [-5000]);
  assert.equal((await gapsFor(shop, 'shipment:cod-2')).length, 0);

  // A monthly-billed seller's charge is on Bhava's invoice instead: no gap, nothing on the balance.
  await shop.sql(`INSERT INTO shipping_settings (tenant_id, charge_billing) VALUES ($1, 'monthly') ON CONFLICT (tenant_id) DO UPDATE SET charge_billing = 'monthly'`, [shop.tenant.id]);
  const third = await shop.placeOrder({ mode: 'cod', totalPaise: 50000 });
  await charge(shop, third, 4000, 'shipment:cod-3');
  await shop.run((p) => p.takeShipping(third.id));
  assert.equal((await gapsFor(shop, 'shipment:cod-3')).length, 0);
  assert.equal((await onBalance(shop, 'shipment:cod-3')).length, 0);
});

test('M-7: with no transfers to take it from (the seller’s own payment account) a courier charge stays a gap for ops, never silently untaken', async (t) => {
  const world = await openWorld(t);
  const { shop } = world;
  await shop.payReady();
  const order = await shop.placeOrder({ mode: 'cod', totalPaise: 80000 });
  await shop.sql(`UPDATE payment_settings SET mode = 'own' WHERE tenant_id = $1`, [shop.tenant.id]);
  await charge(shop, order, 7000, 'shipment:own-1');
  assert.deepEqual(await shop.run((p) => p.takeShipping(order.id)), [], 'nothing can be taken');
  const gaps = await gapsFor(shop, 'shipment:own-1');
  assert.equal(gaps.length, 1, 'ops is told the charge has nothing to be taken from');
  assert.deepEqual([gaps[0].kind, gaps[0].details.reason, gaps[0].details.amountPaise, gaps[0].status], ['settlement_missing', 'shipping_uncollected', 7000, 'open']);
  assert.equal((await onBalance(shop, 'shipment:own-1')).length, 0);

  // The payments check finds such a charge on its own too.
  const other = await shop.placeOrder({ mode: 'cod', totalPaise: 60000 });
  await charge(shop, other, 5000, 'shipment:own-2', `now() - interval '1 hour'`);
  await world.ctx.payments.reconcile.pendingCheck();
  assert.equal((await gapsFor(shop, 'shipment:own-2')).length, 1);
});
