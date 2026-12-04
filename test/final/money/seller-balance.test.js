// M-4 (user decision 2026-11-30): in managed mode a refund gives the shopper back more than the reversal of the seller's
// Route transfer can bring back (the gateway fee Bhava kept, a courier charge already taken, a transfer already settled).
// The shortfall is a debit on the seller's running balance (an audited ledger row in paise, once per refund), and the
// seller's later transfers are cut by what is owed before they are paid out (once per transfer).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addBusiness, consoleUser, onConsole, startWorld } from '../../p0/spec-p0/support.js';
import { postBalance } from '../../../src/modules/payments/balance.js';
import { withTenant } from '../../../src/tenancy.js';
import { openWorld, refundBody } from '../../p4/payments/support.js';

const entries = (shop) => shop.sql('SELECT kind, amount_paise, ref, balance_after_paise, actor FROM seller_balance_entries WHERE tenant_id = $1 ORDER BY id', [shop.tenant.id]);
const balance = async (shop) => Number((await shop.one('SELECT balance_paise FROM seller_balances WHERE tenant_id = $1', [shop.tenant.id]))?.balance_paise ?? 0);
const simTransfer = async (world, payment) => (await world.rzp.get('/state')).transfers.filter((x) => x.source === payment.gateway_payment_id);

async function refundAll(shop, order, amountPaise) {
  const res = await shop.api('POST', `/orders/${order.id}/refunds`, refundBody(amountPaise));
  assert.equal(res.status, 201, res.text);
  assert.equal(res.json.status, 'processed');
  return res.json;
}

test('M-4: a full managed refund leaves the gateway fee on the seller balance, and the next transfer pays it back to Bhava', async (t) => {
  const world = await openWorld(t);
  const { shop } = world;
  await shop.payReady();
  const first = await shop.paidOrder({ totalPaise: 100000 });
  const [p1] = await shop.payments(first.order.id);
  assert.equal(Number(p1.transfer_paise), 97640, 'Rs 1,000 less the 2% fee and its GST');

  const refund = await refundAll(shop, first.order, 100000);
  assert.equal(refund.reversalPaise, 97640, 'all that was transferred came back');
  assert.deepEqual((await entries(shop)).map((e) => [e.kind, Number(e.amount_paise), e.ref, Number(e.balance_after_paise)]), [['refund_shortfall', -2360, `refund:${refund.id}`, -2360]],
    'the Rs 23.60 the reversal could not bring back is owed by the seller');
  assert.equal(await balance(shop), -2360);
  const audit = await shop.sql(`SELECT action, target FROM audit_log WHERE tenant_id = $1 AND action LIKE 'seller_balance.%' ORDER BY id`, [shop.tenant.id]);
  assert.deepEqual(audit.map((a) => [a.action, a.target]), [['seller_balance.refund_shortfall', `refund:${refund.id}`]]);

  // The same refund told again (its webhook) posts nothing more.
  const [stored] = await shop.refunds(first.order.id);
  assert.equal(await shop.run((p) => p.refunds.applyGatewayRefund({ paymentId: Number(p1.id), refund: { id: stored.gateway_refund_id, amountPaise: 100000, status: 'processed' }, type: 'refund.processed' })), 'stale');
  assert.equal((await entries(shop)).length, 1);
  assert.equal(await balance(shop), -2360);

  // The next sale: its transfer is Rs 500 less the fee, less the Rs 23.60 owed.
  const second = await shop.paidOrder({ totalPaise: 50000 });
  let [p2] = await shop.payments(second.order.id);
  assert.equal(Number(p2.transfer_paise), 50000 - 1180 - 2360);
  assert.equal(Number(p2.balance_deducted_paise), 2360);
  const sent = await simTransfer(world, p2);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].amount, 50000 - 1180 - 2360, 'the seller is sent the transfer less what it owed');
  assert.equal(await balance(shop), 0);
  assert.deepEqual((await entries(shop)).map((e) => [e.kind, Number(e.amount_paise), e.ref, Number(e.balance_after_paise)]).slice(1), [['transfer_deduction', 2360, `payment:${p2.id}`, 0]]);

  // Asked again (the payments check): nothing is cut twice and nothing is sent twice.
  await shop.run((p) => p.sendTransfer(Number(p2.id)));
  [p2] = await shop.payments(second.order.id);
  assert.equal(Number(p2.transfer_paise), 50000 - 1180 - 2360);
  assert.equal((await entries(shop)).length, 2);
  assert.equal((await simTransfer(world, p2)).length, 1);

  // A third sale owes nothing: sent whole.
  const third = await shop.paidOrder({ totalPaise: 50000 });
  const [p3] = await shop.payments(third.order.id);
  assert.equal(Number(p3.transfer_paise), 50000 - 1180);
  assert.equal(Number(p3.balance_deducted_paise), 0);
});

test('M-4: a courier charge already taken from the transfer is also owed when the order is refunded in full', async (t) => {
  const world = await openWorld(t);
  const { shop } = world;
  await shop.payReady();
  const { order } = await shop.paidOrder({ totalPaise: 100000 });
  await shop.sql(`INSERT INTO settlement_lines (tenant_id, order_id, kind, amount_paise, ref) VALUES ($1, $2, 'shipping_charge', -8000, 'shipment:701')`, [shop.tenant.id, order.id]);
  await shop.run((p) => p.takeShipping(order.id));
  const refund = await refundAll(shop, order, 100000);
  assert.equal(refund.reversalPaise, 97640 - 8000, 'the reversal is capped at what is left of the transfer');
  const [e] = await entries(shop);
  assert.deepEqual([e.kind, Number(e.amount_paise)], ['refund_shortfall', -10360], 'Rs 23.60 fee and Rs 80 courier: what Bhava paid out and did not get back');
  assert.equal(await balance(shop), -10360);
});

test('M-4: partial refunds post only what each reversal could not bring back', async (t) => {
  const world = await openWorld(t);
  const { shop } = world;
  await shop.payReady();
  const { order } = await shop.paidOrder({ totalPaise: 100000 });
  await refundAll(shop, order, 50000);
  assert.equal((await entries(shop)).length, 0, 'Rs 500 back from a Rs 976.40 transfer: nothing owed');
  const second = await refundAll(shop, order, 50000);
  assert.equal(second.reversalPaise, 47640);
  assert.deepEqual((await entries(shop)).map((e) => [e.kind, Number(e.amount_paise), e.ref]), [['refund_shortfall', -2360, `refund:${second.id}`]]);
});

test('M-4: a debt bigger than the next transfer keeps all of it back, sends nothing, and the rest stays owed', async (t) => {
  const world = await openWorld(t);
  const { shop } = world;
  await shop.payReady();
  const { order } = await shop.paidOrder({ totalPaise: 100000 });
  // A courier charge of Rs 900 was taken from the payout, then the order was refunded in full.
  await shop.sql(`INSERT INTO settlement_lines (tenant_id, order_id, kind, amount_paise, ref) VALUES ($1, $2, 'shipping_charge', -90000, 'shipment:702')`, [shop.tenant.id, order.id]);
  await shop.run((p) => p.takeShipping(order.id));
  await refundAll(shop, order, 100000);
  assert.equal(await balance(shop), -(100000 - 7640));

  const next = await shop.paidOrder({ totalPaise: 50000 });
  const [p] = await shop.payments(next.order.id);
  assert.equal(p.transfer_status, 'withheld');
  assert.equal(Number(p.transfer_paise), 0);
  assert.equal(Number(p.balance_deducted_paise), 48820);
  assert.equal(p.transfer_id, null);
  assert.equal((await simTransfer(world, p)).length, 0, 'nothing is sent to the seller');
  assert.equal(await balance(shop), -(92360 - 48820));

  // The payments check does not send it later, and the daily match does not call it missing.
  await world.age(10 * 60_000);
  const checked = await world.ctx.payments.reconcile.pendingCheck();
  assert.equal(checked.filter((r) => r.paymentId === Number(p.id)).length, 0);
  await world.age(2 * 86_400_000);
  await shop.run((s) => s.reconcile.reconcileBusiness());
  const gaps = await shop.sql(`SELECT kind FROM reconciliation_gaps WHERE tenant_id = $1 AND ref = $2`, [shop.tenant.id, `payment:${p.id}`]);
  assert.deepEqual(gaps, []);

  // Refunding the withheld order: nothing can be taken back from a transfer never sent, so all of it is owed.
  const refund = await refundAll(shop, next.order, 50000);
  assert.equal(refund.reversalStatus, 'recover');
  assert.equal(await balance(shop), -(92360 - 48820) - 50000);
});

test('M-4: a refund whose reversal comes later by Route webhook posts its shortfall then, once', async (t) => {
  const world = await openWorld(t);
  const { shop } = world;
  await shop.payReady();
  const { order } = await shop.paidOrder({ totalPaise: 100000 });
  let [payment] = await shop.payments(order.id);
  // The gateway never answers the refund: it is finished by its webhook, without its reversal.
  await world.rzp.fault({ kind: 'timeout', times: 3, match: { method: 'POST', path: '/v1/payments/*/refund' } });
  const res = await shop.api('POST', `/orders/${order.id}/refunds`, refundBody(100000));
  assert.ok(res.status < 300, res.text);
  await world.rzp.delete('/faults');
  await shop.run((p) => p.refunds.applyGatewayRefund({ paymentId: Number(payment.id), refund: { id: 'rfnd_hook00000009', amountPaise: 100000, status: 'processed', noteRefund: Number(res.json.id) }, type: 'refund.processed' }));
  let [refund] = await shop.refunds(order.id);
  assert.deepEqual([refund.status, refund.reversal_status], ['processed', 'pending']);
  assert.equal((await entries(shop)).length, 0, 'nothing is owed until the reversal is known');

  const reversed = () => shop.run((p) => p.applyTransfer({ paymentId: Number(payment.id), transfer: { id: payment.transfer_id, amountPaise: Number(payment.transfer_paise), amountReversedPaise: 97640 }, type: 'transfer.reversed' }));
  await reversed();
  await reversed();
  [refund] = await shop.refunds(order.id);
  assert.deepEqual([refund.reversal_status, Number(refund.reversal_paise)], ['reversed', 97640]);
  assert.deepEqual((await entries(shop)).map((e) => [e.kind, Number(e.amount_paise), e.ref]), [['refund_shortfall', -2360, `refund:${refund.id}`]]);
  [payment] = await shop.payments(order.id);
  assert.equal(payment.needs_review, false);
});

test('M-4: a refund after the transfer settled owes all of it; a reversal Route reports later is credited back', async (t) => {
  const world = await openWorld(t);
  const { shop } = world;
  await shop.payReady();
  const { order } = await shop.paidOrder({ totalPaise: 100000 });
  let [payment] = await shop.payments(order.id);
  await shop.sql(`UPDATE payments SET transfer_status = 'settled' WHERE tenant_id = $1 AND id = $2`, [shop.tenant.id, payment.id]);
  // Refunded at the gateway's own dashboard: no reversal came with it.
  await shop.run((p) => p.refunds.applyGatewayRefund({ paymentId: Number(payment.id), refund: { id: 'rfnd_dash00000001', amountPaise: 100000, status: 'processed' }, type: 'refund.processed' }));
  const [refund] = await shop.refunds(order.id);
  assert.equal(refund.reversal_status, 'recover');
  assert.equal(await balance(shop), -100000, 'nothing came back from the settled transfer');
  assert.equal((await shop.alerts('refund.recover')).length, 1);

  [payment] = await shop.payments(order.id);
  await shop.run((p) => p.applyTransfer({ paymentId: Number(payment.id), transfer: { id: payment.transfer_id, amountPaise: Number(payment.transfer_paise), amountReversedPaise: 97640 }, type: 'transfer.reversed' }));
  assert.deepEqual((await entries(shop)).map((e) => [e.kind, Number(e.amount_paise), Number(e.balance_after_paise)]), [['refund_shortfall', -100000, -100000], ['late_reversal', 97640, -2360]]);
  assert.equal(await balance(shop), -2360);
});

test('M-4: the seller sees its balance and every movement; another business sees only its own', async (t) => {
  const world = await openWorld(t);
  const { shop } = world;
  await shop.payReady();
  const { order } = await shop.paidOrder({ totalPaise: 100000 });
  const refund = await refundAll(shop, order, 100000);
  const res = await shop.api('GET', '/settlements/balance');
  assert.equal(res.status, 200, res.text);
  // Money is never a negative amount in the API (test/p0/api-contract): a signed balance is an amount and who it is owed to.
  assert.deepEqual(res.json.balance, { amountPaise: 2360, owedTo: 'bhava' });
  assert.equal(res.json.owedPaise, 2360);
  assert.equal(res.json.heldPaise, 0);
  assert.deepEqual(res.json.items.map((e) => [e.kind, e.creditPaise, e.debitPaise, e.balanceAfter, e.orderNumber]), [['refund_shortfall', 0, 2360, { amountPaise: 2360, owedTo: 'bhava' }, order.order_number]]);
  assert.equal(res.json.items[0].ref, `refund:${refund.id}`);

  const other = await world.secondBusiness();
  const theirs = await other.api('GET', '/settlements/balance');
  assert.equal(theirs.status, 200, theirs.text);
  assert.deepEqual([theirs.json.balance.amountPaise, theirs.json.items.length], [0, 0]);


  // The app cannot write the ledger or the balance except through the posting function.
  const tables = await shop.sql(`SELECT table_name, privilege_type FROM information_schema.role_table_grants WHERE grantee = 'bhava_app' AND table_name IN ('seller_balances', 'seller_balance_entries') ORDER BY 1, 2`);
  if (tables.length) assert.deepEqual(tables.map((r) => [r.table_name, r.privilege_type]), [['seller_balance_entries', 'SELECT'], ['seller_balances', 'SELECT']]);
});

test('M-4: the platform team reads a business balance and its ledger on the console host', async (t) => {
  const app = await startWorld(t);
  const owing = await addBusiness(app, { slug: 'owing-shop', name: 'Owing Shop' });
  const clear = await addBusiness(app, { slug: 'clear-shop', name: 'Clear Shop' });
  const post = (business, entry) => withTenant(business.tenant, () => app.db.tx((tx) => postBalance(tx, entry)));
  await post(owing, { kind: 'refund_shortfall', amountPaise: -2360, ref: 'refund:41' });
  assert.equal((await post(owing, { kind: 'refund_shortfall', amountPaise: -2360, ref: 'refund:41' })).created, false, 'the same refund posts once');
  await post(owing, { kind: 'transfer_deduction', amountPaise: 1000, ref: 'payment:77' });

  const support = await consoleUser(app, 'support');
  const res = await onConsole(app, support, `/tenants/${owing.tenant.id}/seller-balance`);
  assert.equal(res.status, 200, res.text);
  const seen = JSON.parse(res.text);
  assert.deepEqual([seen.balance, seen.owedPaise, seen.heldPaise], [{ amountPaise: 1360, owedTo: 'bhava' }, 1360, 0]);
  assert.deepEqual(seen.items.map((e) => [e.kind, e.creditPaise, e.debitPaise, e.balanceAfter, e.ref]), [
    ['transfer_deduction', 1000, 0, { amountPaise: 1360, owedTo: 'bhava' }, 'payment:77'],
    ['refund_shortfall', 0, 2360, { amountPaise: 2360, owedTo: 'bhava' }, 'refund:41'],
  ]);
  assert.equal(JSON.parse((await onConsole(app, support, `/tenants/${clear.tenant.id}/seller-balance`)).text).items.length, 0);
  assert.equal((await onConsole(app, support, '/tenants/999999/seller-balance')).status, 404);
  // Not on a business's own address.
  assert.equal((await onConsole(app, support, `/tenants/${owing.tenant.id}/seller-balance`, { host: owing.host })).status, 404);
});
