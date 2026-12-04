// R10-STMT follow-ups (money): the monthly settlement statement has two writers (billing's monthly job, statements.build,
// and the usage track's, statements.run, with its files) and the month's pass-through charges taken at payout had two too.
// One month's statement must say the same whichever writer made it: one computation of the month's figures from the
// settlement lines, and the balance from the seller balance's ledger. And the gateway fees and courier charges a payout took
// are recorded once per business and month, however many of the jobs run, in whatever order.
//
// The case that told them apart: a sale in month 1 refunded in full on its last day, with Route's reversal of the transfer
// (and so the shortfall on the seller balance) arriving on the first day of month 2; in month 2 a smaller sale, whose
// transfer takes the shortfall, and a part refund of it. Month 2 has more reversed than paid out.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { usageMonthOf } from '../../../src/contracts/billing.js';
import { billingFor } from '../../../src/modules/billing/index.js';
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

async function twoMonths(t) {
  const world = await openWorld(t);
  const { shop } = world;
  await shop.payReady();
  const [m1, m2] = [monthsBack(2), monthsBack(1)];
  const at = (sqlText, params) => shop.sql(sqlText, [shop.tenant.id, ...params]);

  /** A paid order whose Route transfer to the seller has gone through (the transfer line is written then). */
  const paidAndSent = async (totalPaise) => {
    const paid = await shop.paidOrder({ totalPaise });
    const [payment] = await shop.payments(paid.order.id);
    const transfer = (await world.rzp.get('/state')).transfers.find((x) => x.source === payment.gateway_payment_id);
    await world.rzp.post('/transfers/settle', { id: transfer.id });
    await world.settle();
    assert.equal((await shop.payments(paid.order.id))[0].transfer_status, 'processed');
    return paid;
  };

  const first = await paidAndSent(100000);
  await at('UPDATE settlement_lines SET occurred_at = $3::timestamptz WHERE tenant_id = $1 AND order_id = $2', [first.order.id, ist(`${m1.slice(0, 8)}10`, '11:00:00')]);
  const res1 = await shop.api('POST', `/orders/${first.order.id}/refunds`, refundBody(100000));
  assert.equal(res1.status, 201, res1.text);
  await world.settle();
  await at(`UPDATE settlement_lines SET occurred_at = $3::timestamptz WHERE tenant_id = $1 AND order_id = $2 AND kind = 'refund'`, [first.order.id, ist(lastDay(m1), '12:00:00')]);
  await at(`UPDATE settlement_lines SET occurred_at = $3::timestamptz WHERE tenant_id = $1 AND order_id = $2 AND kind = 'transfer_reversal'`, [first.order.id, ist(m2, '12:00:00')]);
  await at('UPDATE seller_balance_entries SET created_at = $3::timestamptz WHERE tenant_id = $1 AND ref = $2', [`refund:${res1.json.id}`, ist(m2, '12:00:00')]);

  const second = await paidAndSent(50000);
  const res2 = await shop.api('POST', `/orders/${second.order.id}/refunds`, refundBody(10000));
  assert.equal(res2.status, 201, res2.text);
  await world.settle();
  const [p2] = await shop.payments(second.order.id);
  await at('UPDATE settlement_lines SET occurred_at = $3::timestamptz WHERE tenant_id = $1 AND order_id = $2', [second.order.id, ist(`${m2.slice(0, 8)}10`, '11:00:00')]);
  await at('UPDATE seller_balance_entries SET created_at = $3::timestamptz WHERE tenant_id = $1 AND ref = ANY($2::text[])', [[`payment:${p2.id}`, `refund:${res2.json.id}`], ist(`${m2.slice(0, 8)}10`, '11:00:00')]);

  const lines = await at(`SELECT kind, sum(amount_paise)::bigint AS total FROM settlement_lines WHERE tenant_id = $1 AND occurred_at >= $2::timestamptz AND occurred_at < $3::timestamptz GROUP BY kind`, [ist(m2, '00:00:00'), ist(monthsBack(0), '00:00:00')]);
  const sum = (kind) => Number(lines.find((l) => l.kind === kind)?.total ?? 0);
  assert.ok(-sum('transfer_reversal') > sum('transfer'), 'the case: month 2 has more reversed than paid out');
  assert.equal(-sum('refund'), 10000, 'and a refund of its own');
  return { world, shop, months: [m1, m2] };
}

/** Everything a statement says about its month except the reconciliation (each writer checks the gateway its own way). */
const said = (row) => ({
  openingPaise: Number(row.opening_balance_paise), salesPaise: Number(row.sales_paise), refundsPaise: Number(row.refunds_paise), gatewayFeesPaise: Number(row.gateway_fees_paise),
  shippingPaise: Number(row.shipping_paise), commissionPaise: Number(row.commission_paise), payoutsPaise: Number(row.payouts_paise), closingPaise: Number(row.closing_balance_paise),
  movementsPaise: Number(row.balance_movements_paise), movements: row.balance_movements, counts: row.counts,
  payouts: (row.payouts ?? []).map((p) => ({ transferId: String(p.transferId), amountPaise: Number(p.amountPaise), at: new Date(p.at).toISOString(), ...(p.reversalOf ? { reversalOf: p.reversalOf } : {}) })),
});

test('R10-STMT: billing\'s statement and the usage track\'s give the same figures for a month, with a refund in month 1 and its reversal in month 2', async (t) => {
  const { world, shop, months } = await twoMonths(t);
  const billing = billingFor(world.ctx).statements;
  const usage = usageFor(world.ctx).statements;

  const byBilling = [];
  for (const month of months) byBilling.push(said(await shop.inTenant(() => billing.build(month))));
  await shop.sql('DELETE FROM settlement_statements WHERE tenant_id = $1', [shop.tenant.id]);
  const byUsage = [];
  for (const month of months) byUsage.push(said(await shop.inTenant(() => usage.run(month, { at: new Date() }))));

  for (let i = 0; i < months.length; i++) assert.deepEqual(byUsage[i], byBilling[i], `${months[i]}: both writers say the same`);
  // And what they say is the month's own: the refund where it was paid, the payouts what Route sent, the balance the ledger's.
  const [one, two] = byBilling;
  assert.deepEqual([one.salesPaise, one.refundsPaise, two.salesPaise, two.refundsPaise], [100000, 100000, 50000, 10000], 'refunds in the month they were paid, never netted against another month\'s reversal');
  // PROVISIONAL (R10-STMT2 decision 2026-12-04): the reversal of month 1's payout is its own line with month 1 (reversalOf),
  // not set against month 2's payouts (until then month 2 showed 0 payouts and a 'reversals_beyond_payouts' mismatch).
  const earlier = two.payouts.filter((p) => p.reversalOf);
  assert.deepEqual(earlier.map((p) => [p.transferId, p.reversalOf]), [[one.payouts[0].transferId, months[0].slice(0, 7)]], "the reversal of month 1's payout, as its own line");
  const own = two.payouts.filter((p) => !p.reversalOf).reduce((sum, p) => sum + p.amountPaise, 0);
  assert.equal(two.payoutsPaise, own - 10000, "month 2's payouts are its own transfers less the reversal of its own part refund");
  assert.equal(one.payouts[0].transferId.startsWith('trf_'), true, 'a payout is named by its Route transfer');
  assert.equal(two.openingPaise, one.closingPaise);
  assert.equal(two.closingPaise, two.openingPaise + two.movementsPaise);
});

test('R10-STMT: the gateway fees and courier charges a payout took are recorded once per business and month, whichever statement jobs run', async (t) => {
  const { world, shop, months } = await twoMonths(t);
  const billing = billingFor(world.ctx).statements;
  const usage = usageFor(world.ctx);
  const [m1] = months;
  const summary = () => shop.inTenant(() => usage.passThrough.summary(m1));

  const built = await shop.inTenant(() => billing.build(m1));
  await shop.inTenant(() => usage.passThrough.collect(m1));
  await usage.sweepPassThrough();
  await shop.inTenant(() => billing.build(m1));
  await shop.inTenant(() => usage.statements.run(m1, { at: new Date() }));
  await shop.inTenant(() => usage.passThrough.collect(m1));

  const fees = (await summary()).filter((s) => s.kind === 'gateway_fee');
  assert.deepEqual(fees, [{ kind: 'gateway_fee', collectedBy: 'payout', rows: 1, quantity: 1, amountPaise: Number(built.gateway_fees_paise) }], 'the month\'s fee once, at cost');
  const [{ n }] = await shop.sql(`SELECT count(*)::int AS n FROM pass_through_charges WHERE tenant_id = $1 AND collected_by = 'payout' AND period = $2::date`, [shop.tenant.id, m1]);
  assert.equal(n, 1, 'one payment in the month, one row');
});

test('R10-STMT: migration 1015 drops billing\'s month row only where the one writer recorded the same month; a month only billing recorded keeps it', async (t) => {
  const { shop, months } = await twoMonths(t);
  const [m1, m2] = months;
  const put = (kind, period, ref, collectedBy = 'payout') => shop.sql(
    'INSERT INTO pass_through_charges (tenant_id, kind, amount_paise, quantity, period, collected_by, source_ref) VALUES ($1, $2, 2360, 1, $3::date, $4, $5)', [shop.tenant.id, kind, period, collectedBy, ref],
  );
  await shop.sql('DELETE FROM pass_through_charges WHERE tenant_id = $1', [shop.tenant.id]);
  await put('gateway_fee', m1, `month:${m1.slice(0, 7)}`);
  await put('gateway_fee', m1, 'payment:1');
  await put('gateway_fee', m2, `month:${m2.slice(0, 7)}`);
  await put('whatsapp', m1, `month:${m1.slice(0, 7)}`, 'invoice');
  const migration = await readFile(new URL('../../../src/db/migrations/1015_pass_through_one_writer.sql', import.meta.url), 'utf8');
  await shop.sql(migration);
  const left = await shop.sql('SELECT kind, to_char(period, \'YYYY-MM-DD\') AS period, collected_by, source_ref FROM pass_through_charges WHERE tenant_id = $1 ORDER BY id', [shop.tenant.id]);
  assert.deepEqual(left.map((r) => [r.kind, r.period, r.collected_by, r.source_ref]), [
    ['gateway_fee', m1, 'payout', 'payment:1'],
    ['gateway_fee', m2, 'payout', `month:${m2.slice(0, 7)}`],
    ['whatsapp', m1, 'invoice', `month:${m1.slice(0, 7)}`],
  ]);
});
