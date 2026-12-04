// R7-MONEY-4b (PROVISIONAL, coordinator's recommended option, user to confirm): a courier charge on Bhava's courier
// account for a cash-on-delivery order (charge taken "from the payout") has no Route transfer to come off. It is a debit on
// the seller's running balance (M-4), kind cod_courier_charge, taken from the seller's next managed transfer, and shown in
// the balance section of the seller's statement (API, CSV) and the balance view.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { usageMonthOf } from '../../../src/contracts/billing.js';
import { SellerBalance, SettlementStatement } from '../../../src/contracts/api/index.js';
import { billingFor } from '../../../src/modules/billing/index.js';
import { openWorld, raw } from '../../p4/payments/support.js';

const lastMonth = () => {
  const d = new Date(`${usageMonthOf(new Date())}T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() - 1);
  return d.toISOString().slice(0, 10);
};
const entries = (shop) => shop.sql('SELECT kind, amount_paise, ref, balance_after_paise FROM seller_balance_entries WHERE tenant_id = $1 ORDER BY id', [shop.tenant.id]);
const balance = async (shop) => Number((await shop.one('SELECT balance_paise FROM seller_balances WHERE tenant_id = $1', [shop.tenant.id]))?.balance_paise ?? 0);

test('R7-MONEY-4b: a COD courier charge is owed on the seller balance, taken from the next transfer, and shown on the statement', async (t) => {
  const world = await openWorld(t);
  const { shop } = world;
  await shop.payReady();
  const cod = await shop.placeOrder({ mode: 'cod', totalPaise: 80000 });
  await shop.sql(`INSERT INTO settlement_lines (tenant_id, order_id, kind, amount_paise, ref) VALUES ($1, $2, 'shipping_charge', -7000, 'shipment:9001')`, [shop.tenant.id, cod.id]);
  await shop.run((p) => p.takeShipping(cod.id));
  assert.deepEqual((await entries(shop)).map((e) => [e.kind, Number(e.amount_paise), e.ref, Number(e.balance_after_paise)]), [['cod_courier_charge', -7000, 'shipment:9001', -7000]]);
  assert.equal(await balance(shop), -7000, 'the seller owes the Rs 70 courier charge');
  const audit = await shop.sql(`SELECT action, target FROM audit_log WHERE tenant_id = $1 AND action LIKE 'seller_balance.%' ORDER BY id`, [shop.tenant.id]);
  assert.deepEqual(audit.map((a) => [a.action, a.target]), [['seller_balance.cod_courier_charge', 'shipment:9001']]);

  // The next managed sale's transfer is Rs 500 less the fee, less the Rs 70 owed.
  const sale = await shop.paidOrder({ totalPaise: 50000 });
  const [p] = await shop.payments(sale.order.id);
  assert.equal(Number(p.balance_deducted_paise), 7000);
  assert.equal(Number(p.transfer_paise), 50000 - 1180 - 7000);
  const sent = (await world.rzp.get('/state')).transfers.filter((x) => x.source === p.gateway_payment_id);
  assert.deepEqual(sent.map((x) => x.amount), [50000 - 1180 - 7000], 'the seller is sent the transfer less the courier charge');
  assert.equal(await balance(shop), 0);

  // The balance view lists it under its own kind.
  const view = await shop.api('GET', '/settlements/balance');
  assert.equal(view.status, 200, view.text);
  // The same figures in the balance API's shape (R11-FIX-1): a debit is owed to Bhava, a credit is in the seller's favour.
  assert.deepEqual(SellerBalance.parse(view.json).items.map((e) => [e.kind, e.creditPaise, e.debitPaise]), [['transfer_deduction', 7000, 0], ['cod_courier_charge', 0, 7000]]);

  // The statement's balance section (both movements in a closed month).
  const month = lastMonth();
  await shop.sql(`UPDATE seller_balance_entries SET created_at = $2::timestamptz WHERE tenant_id = $1`, [shop.tenant.id, `${month.slice(0, 8)}10T11:00:00+05:30`]);
  const row = await shop.inTenant(() => billingFor(world.ctx).statements.build(month));
  assert.deepEqual([Number(row.opening_balance_paise), Number(row.closing_balance_paise)], [0, 0]);
  assert.deepEqual((row.balance_movements ?? []).map((m) => [m.kind, Number(m.amountPaise)]), [['cod_courier_charge', -7000], ['transfer_deduction', 7000]]);
  const list = await shop.api('GET', '/billing/statements');
  assert.equal(list.status, 200, list.text);
  const statement = list.json.items.map((s) => SettlementStatement.parse(s)).find((s) => s.month === month);
  assert.deepEqual(statement.balanceMovements.map((m) => [m.kind, m.amountPaise, m.balanceAfterPaise, m.orderNumber]), [['cod_courier_charge', -7000, -7000, cod.order_number], ['transfer_deduction', 7000, 0, sale.order.order_number]]);
  const link = await shop.api('GET', `/billing/statements/${statement.id}/file?format=csv`);
  assert.equal(link.status, 200, link.text);
  const file = await raw(world.port, link.json.fileUrl, { host: shop.host, headers: { authorization: `Bearer ${shop.token}` } });
  assert.equal(file.status, 200);
  assert.equal(file.text.split('\n').filter((l) => l.startsWith('Courier charge on a cash-on-delivery order,')).length, 1, 'one labelled row in the balance section');
});
