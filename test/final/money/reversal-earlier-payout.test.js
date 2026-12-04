// PROVISIONAL (R10-STMT2 decision, 2026-12-04, user to confirm): a Route reversal in one month of a payout made in an earlier
// month (a refund on the last day of month 1, Route taking the transfer back on the first day of month 2) is not set against
// month 2's payouts and does not make month 2's statement a mismatch. It is its own line, "reversal of an earlier payout",
// with the month of the payout it takes back, and it still counts in what month 2 paid out in all, as the gateway's report
// for month 2 does. Both statement writers say the same.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { usageMonthOf } from '../../../src/contracts/billing.js';
import { billingFor } from '../../../src/modules/billing/index.js';
import { statementCsv as billingCsv } from '../../../src/modules/billing/files.js';
import { usageFor } from '../../../src/modules/usage/index.js';
import { openWorld, refundBody } from '../../p4/payments/support.js';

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

/**
 * Month 1: a sale paid out (Route transfer 1), refunded in full on the month's last day. Month 2: Route's reversal of
 * transfer 1 on the 1st, a smaller sale paid out (transfer 2, less the shortfall the refund left on the balance) and a part
 * refund of it reversed from transfer 2. The simulator's clock is set so its settlement report puts each in the same month.
 */
async function reversalNextMonth(t) {
  const world = await openWorld(t);
  const { shop } = world;
  await shop.payReady();
  const [m1, m2] = [monthsBack(2), monthsBack(1)];
  const at = (sqlText, params) => shop.sql(sqlText, [shop.tenant.id, ...params]);
  const simAt = (when) => world.rzp.post('/clock', { now: +new Date(when) });
  t.after(() => world.rzp.post('/clock', { now: Date.now() }).catch(() => {}));

  const paidAndSent = async (totalPaise) => {
    const paid = await shop.paidOrder({ totalPaise });
    const [payment] = await shop.payments(paid.order.id);
    const transfer = (await world.rzp.get('/state')).transfers.find((x) => x.source === payment.gateway_payment_id);
    await world.rzp.post('/transfers/settle', { id: transfer.id });
    await world.settle();
    assert.equal((await shop.payments(paid.order.id))[0].transfer_status, 'processed');
    return paid;
  };

  await simAt(ist(`${m1.slice(0, 8)}10`, '11:00:00'));
  const first = await paidAndSent(100000);
  await at('UPDATE settlement_lines SET occurred_at = $3::timestamptz WHERE tenant_id = $1 AND order_id = $2', [first.order.id, ist(`${m1.slice(0, 8)}10`, '11:00:00')]);

  await simAt(ist(m2, '12:00:00'));
  const res1 = await shop.api('POST', `/orders/${first.order.id}/refunds`, refundBody(100000));
  assert.equal(res1.status, 201, res1.text);
  await world.settle();
  await at(`UPDATE settlement_lines SET occurred_at = $3::timestamptz WHERE tenant_id = $1 AND order_id = $2 AND kind = 'refund'`, [first.order.id, ist(lastDay(m1), '12:00:00')]);
  await at(`UPDATE settlement_lines SET occurred_at = $3::timestamptz WHERE tenant_id = $1 AND order_id = $2 AND kind = 'transfer_reversal'`, [first.order.id, ist(m2, '12:00:00')]);
  await at('UPDATE seller_balance_entries SET created_at = $3::timestamptz WHERE tenant_id = $1 AND ref = $2', [`refund:${res1.json.id}`, ist(m2, '12:00:00')]);
  const [{ back }] = await at(`SELECT -sum(amount_paise)::bigint AS back FROM settlement_lines WHERE tenant_id = $1 AND order_id = $2 AND kind = 'transfer_reversal'`, [first.order.id]);
  const [transfer1] = await shop.payments(first.order.id);

  await simAt(ist(`${m2.slice(0, 8)}10`, '11:00:00'));
  const second = await paidAndSent(50000);
  const res2 = await shop.api('POST', `/orders/${second.order.id}/refunds`, refundBody(10000));
  assert.equal(res2.status, 201, res2.text);
  await world.settle();
  const [p2] = await shop.payments(second.order.id);
  await at('UPDATE settlement_lines SET occurred_at = $3::timestamptz WHERE tenant_id = $1 AND order_id = $2', [second.order.id, ist(`${m2.slice(0, 8)}10`, '11:00:00')]);
  await at('UPDATE seller_balance_entries SET created_at = $3::timestamptz WHERE tenant_id = $1 AND ref = ANY($2::text[])', [[`payment:${p2.id}`, `refund:${res2.json.id}`], ist(`${m2.slice(0, 8)}10`, '11:00:00')]);
  const [{ sent2, back2 }] = await at(
    `SELECT sum(amount_paise) FILTER (WHERE kind = 'transfer')::bigint AS sent2, -sum(amount_paise) FILTER (WHERE kind = 'transfer_reversal')::bigint AS back2 FROM settlement_lines WHERE tenant_id = $1 AND order_id = $2`,
    [second.order.id],
  );
  assert.ok(Number(back) > Number(sent2) - Number(back2), 'the case: month 2 has more reversed than it paid out');
  return { world, shop, months: [m1, m2], earlier: { transferId: transfer1.transfer_id, amountPaise: Number(back) }, month2: { sentPaise: Number(sent2), backPaise: Number(back2) } };
}

test('R10-STMT2: a reversal of an earlier month\'s payout is its own line with that month, counted in what was paid out, and no mismatch', async (t) => {
  const { world, shop, months, earlier, month2 } = await reversalNextMonth(t);
  const [m1, m2] = months;
  const usage = usageFor(world.ctx).statements;
  const one = await shop.inTenant(() => usage.run(m1, { at: new Date() }));
  const two = await shop.inTenant(() => usage.run(m2, { at: new Date() }));

  assert.deepEqual(two.reconciliation_details.differences, [], JSON.stringify(two.reconciliation_details));
  assert.equal(two.reconciliation, 'matched', 'the reversal of month 1\'s payout no longer marks month 2 a mismatch');
  assert.equal(one.reconciliation, 'matched', JSON.stringify(one.reconciliation_details));
  assert.equal(Number(two.payouts_paise), month2.sentPaise - month2.backPaise, 'month 2\'s payouts are its own transfers less their own reversals');
  assert.equal(two.reconciliation_details.payments.ourPayoutsPaise, month2.sentPaise - month2.backPaise - earlier.amountPaise, 'and the earlier payout\'s reversal still counts in what was paid out in all');
  assert.equal(two.reconciliation_details.payments.ourPayoutsPaise, two.reconciliation_details.payments.reportPayoutsPaise);

  // The seller API: its own line, with the month of the payout it takes back.
  const res = await shop.api('GET', '/billing/statements');
  assert.equal(res.status, 200, res.text);
  const listed = res.json.items.find((s) => s.month === m2);
  assert.deepEqual(listed.earlierPayoutReversals.map((r) => [r.transferId, r.amountPaise, r.payoutMonth]), [[earlier.transferId, earlier.amountPaise, m1.slice(0, 7)]]);
  assert.ok(listed.payouts.every((p) => p.transferId !== earlier.transferId), 'not one of month 2\'s payouts');
  assert.deepEqual(res.json.items.find((s) => s.month === m1).earlierPayoutReversals, []);

  // The files say it too, as its own line with the month.
  assert.ok(two.csv_key, 'the files were written');
  const csv = (await shop.inTenant(() => usage.file(two.id, 'csv'))).buffer.toString();
  assert.match(csv, new RegExp(`Reversal of an earlier payout \\(${m1.slice(0, 7)}\\),${earlier.transferId},-${earlier.amountPaise},`));
  assert.match(csv, new RegExp(`Reversals of earlier payouts,${earlier.amountPaise}`));
  assert.match(csv, new RegExp(`Paid out in all,${-(month2.sentPaise - month2.backPaise - earlier.amountPaise)}`));
});

test('R10-STMT2: billing\'s writer says the same and matches the gateway report for month 2', async (t) => {
  const { world, shop, months, earlier, month2 } = await reversalNextMonth(t);
  const [, m2] = months;
  const billing = billingFor(world.ctx).statements;
  const row = await shop.inTenant(() => billing.build(m2));
  assert.equal(row.reconciliation, 'matched', JSON.stringify(row.reconciliation_details));
  assert.equal(Number(row.payouts_paise), month2.sentPaise - month2.backPaise);
  assert.deepEqual(row.reconciliation_details, {
    gatewayPaise: month2.sentPaise - month2.backPaise - earlier.amountPaise, payoutsPaise: month2.sentPaise - month2.backPaise,
    earlierPayoutReversalsPaise: earlier.amountPaise, paidOutPaise: month2.sentPaise - month2.backPaise - earlier.amountPaise,
  });
  const csv = billingCsv(row).toString('utf8');
  assert.match(csv, new RegExp(`Reversal of an earlier payout \\(${months[0].slice(0, 7)}\\) ${earlier.transferId},-${earlier.amountPaise},`));
  assert.match(csv, new RegExp(`Reversals of earlier payouts \\(paise\\),${earlier.amountPaise}`));
});
