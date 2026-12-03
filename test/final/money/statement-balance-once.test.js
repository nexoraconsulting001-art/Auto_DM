// R9-M4-F1 (follow-up to M-4, user decision 2026-11-30): the seller's running balance with Bhava (seller_balances and its
// ledger) is the one record of what a managed seller owes. A refund shortfall is a debit there and comes off a later
// transfer. The monthly settlement statement (both of its writers: billing's monthly job and the usage track's) and the
// Statement screen's summary must show that balance, its movements and its closing figure from the ledger, never a debt
// worked out again from the month's lines and carried to the next month: the shortfall appears exactly once, across a
// statement month boundary, and is gone once a transfer has taken it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { usageMonthOf } from '../../../src/contracts/billing.js';
import { SettlementStatement } from '../../../src/contracts/api/billing.js';
import { billingFor } from '../../../src/modules/billing/index.js';
import { usageFor } from '../../../src/modules/usage/index.js';
import { openWorld, raw, refundBody } from '../../p4/payments/support.js';

const monthsBack = (k) => {
  const d = new Date(`${usageMonthOf(new Date())}T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() - k);
  return d.toISOString().slice(0, 10);
};
const lastDay = (month) => {
  const d = new Date(`${month}T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() + 1);
  d.setUTCDate(0);
  return d.toISOString().slice(0, 10);
};
const ist = (dayText, time) => `${dayText}T${time}+05:30`;

/** Three closed months: a sale in the first, its refund on the last day of it with the reversal arriving the next day, a later sale's transfer paying the debt off in the third. */
async function threeMonths(t) {
  const world = await openWorld(t);
  const { shop } = world;
  await shop.payReady();
  const [m1, m2, m3] = [monthsBack(3), monthsBack(2), monthsBack(1)];

  const first = await shop.paidOrder({ totalPaise: 100000 });
  const [p1] = await shop.payments(first.order.id);
  assert.equal(Number(p1.transfer_paise), 97640);
  await world.settle();
  await shop.sql(`UPDATE settlement_lines SET occurred_at = $3::timestamptz WHERE tenant_id = $1 AND order_id = $2`, [shop.tenant.id, first.order.id, ist(`${m1.slice(0, 8)}10`, '11:00:00')]);

  const res = await shop.api('POST', `/orders/${first.order.id}/refunds`, refundBody(100000));
  assert.equal(res.status, 201, res.text);
  const refund = res.json;
  assert.equal(refund.reversalPaise, 97640);
  await world.settle();
  // The refund was paid on the last day of the first month; Route's reversal of the transfer (and so the shortfall) came the next day.
  await shop.sql(`UPDATE settlement_lines SET occurred_at = $3::timestamptz WHERE tenant_id = $1 AND order_id = $2 AND kind = 'refund'`, [shop.tenant.id, first.order.id, ist(lastDay(m1), '12:00:00')]);
  await shop.sql(`UPDATE settlement_lines SET occurred_at = $3::timestamptz WHERE tenant_id = $1 AND order_id = $2 AND kind = 'transfer_reversal'`, [shop.tenant.id, first.order.id, ist(m2, '12:00:00')]);
  const moved = await shop.sql(`UPDATE seller_balance_entries SET created_at = $3::timestamptz WHERE tenant_id = $1 AND ref = $2 RETURNING kind, amount_paise`, [shop.tenant.id, `refund:${refund.id}`, ist(m2, '12:00:00')]);
  assert.deepEqual(moved.map((e) => [e.kind, Number(e.amount_paise)]), [['refund_shortfall', -2360]], 'the ledger has the shortfall once');

  const second = await shop.paidOrder({ totalPaise: 50000 });
  const [p2] = await shop.payments(second.order.id);
  assert.equal(Number(p2.balance_deducted_paise), 2360, 'the next transfer took what was owed');
  await world.settle();
  await shop.sql(`UPDATE settlement_lines SET occurred_at = $3::timestamptz WHERE tenant_id = $1 AND order_id = $2`, [shop.tenant.id, second.order.id, ist(`${m3.slice(0, 8)}10`, '11:00:00')]);
  await shop.sql(`UPDATE seller_balance_entries SET created_at = $3::timestamptz WHERE tenant_id = $1 AND ref = $2`, [shop.tenant.id, `payment:${p2.id}`, ist(`${m3.slice(0, 8)}10`, '11:00:00')]);
  const [{ balance_paise: now }] = await shop.sql('SELECT balance_paise FROM seller_balances WHERE tenant_id = $1', [shop.tenant.id]);
  assert.equal(Number(now), 0, 'nothing is owed any more');
  return { world, shop, months: [m1, m2, m3], first, refund };
}

const figures = (row) => ({
  opening: Number(row.opening_balance_paise), closing: Number(row.closing_balance_paise),
  movements: (row.balance_movements ?? []).map((m) => [m.kind, Number(m.amountPaise)]),
});

/** What each month's statement says about the balance, and that the shortfall is on exactly one of them. */
function assertOnce(rows, label) {
  assert.deepEqual(rows.map(figures), [
    { opening: 0, closing: 0, movements: [] },
    { opening: 0, closing: -2360, movements: [['refund_shortfall', -2360]] },
    { opening: -2360, closing: 0, movements: [['transfer_deduction', 2360]] },
  ], `${label}: the balance on each statement is the ledger's: not owed before the reversal came, owed once after it, paid off by the transfer`);
  const shortfalls = rows.flatMap((r) => r.balance_movements ?? []).filter((m) => m.kind === 'refund_shortfall');
  assert.equal(shortfalls.length, 1, `${label}: the shortfall is on one statement only`);
}

test('R9-M4-F1: billing\'s monthly statement shows the seller balance from its ledger: a refund shortfall once, across a month boundary, cleared by the transfer that took it', async (t) => {
  const { world, shop, months, first } = await threeMonths(t);
  const statements = billingFor(world.ctx).statements;
  const rows = [];
  for (const month of months) rows.push(await shop.inTenant(() => statements.build(month)));
  assertOnce(rows, 'billing');
  assert.equal(rows[1].balance_movements[0].orderNumber, first.order.order_number, 'the movement names its order');

  // The seller reads the same through the API, and the CSV lists the shortfall once.
  const list = await shop.api('GET', '/billing/statements');
  assert.equal(list.status, 200, list.text);
  const items = list.json.items.map((s) => SettlementStatement.parse(s));
  const byMonth = Object.fromEntries(items.map((s) => [s.month, s]));
  assert.deepEqual(byMonth[months[0]].closingBalance, { amountPaise: 0, owedTo: 'business' });
  assert.deepEqual(byMonth[months[1]].closingBalance, { amountPaise: 2360, owedTo: 'bhava' });
  assert.deepEqual(byMonth[months[1]].balanceMovements.map((m) => [m.kind, m.amountPaise, m.balanceAfterPaise]), [['refund_shortfall', -2360, -2360]]);
  assert.deepEqual(byMonth[months[2]].openingBalance, { amountPaise: 2360, owedTo: 'bhava' });
  assert.deepEqual(byMonth[months[2]].closingBalance, { amountPaise: 0, owedTo: 'business' });
  let shortfallRows = 0;
  for (const s of items) {
    const link = await shop.api('GET', `/billing/statements/${s.id}/file?format=csv`);
    assert.equal(link.status, 200, link.text);
    const file = await raw(world.port, link.json.fileUrl, { host: shop.host, headers: { authorization: `Bearer ${shop.token}` } });
    assert.equal(file.status, 200);
    const csv = file.text;
    shortfallRows += csv.split('\n').filter((l) => l.startsWith('Refund not covered by your transfer,')).length;
  }
  assert.equal(shortfallRows, 1, 'the shortfall is one row on one statement file');
});

test('R9-M4-F1: the usage track\'s statement writer (with its files) reads the same ledger, and the Statement summary owes only what the balance owes', async (t) => {
  const { world, shop, months } = await threeMonths(t);
  const statements = usageFor(world.ctx).statements;
  const rows = [];
  for (const month of months) rows.push(await shop.inTenant(() => statements.run(month, { at: new Date() })));
  assertOnce(rows, 'usage');
  assert.ok(rows.every((r) => r.csv_key && r.pdf_key), 'each month has its files');
  let shortfallRows = 0;
  for (const r of rows) {
    const csv = (await shop.inTenant(() => statements.file(r.id, 'csv'))).buffer.toString();
    shortfallRows += csv.split('\r\n').filter((l) => l.startsWith('Refund not covered by your transfer,')).length;
  }
  assert.equal(shortfallRows, 1, 'the shortfall is one row on one statement file');

  // The Statement screen's totals for each month: what is owed is the balance at the end of the dates, never the dates' own
  // lines netted (the first month's lines hold the refund but not its reversal, which is not a debt of Rs 23.60 or Rs 1,000).
  const owed = [];
  for (const month of months) {
    const res = await shop.api('GET', `/settlements/summary?from=${month}&to=${lastDay(month)}`);
    assert.equal(res.status, 200, res.text);
    owed.push(res.json.recoverablePaise);
  }
  assert.deepEqual(owed, [0, 2360, 0], 'owed only while the balance owed it');
});
