// The settlement statement's two files as the seller gets them (PRD 5.12, F-83): every figure, sign and label of the CSV,
// a spreadsheet that can't run a cell as a formula, and the PDF's lines as a reader sees them. Pure: no database, no clock.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { csvCell, statementCsv, statementPdf } from '../../../src/modules/usage/render.js';
import { pdfRows } from '../billing/pdf-rows.js';

const at = (day) => new Date(`2026-10-${String(day).padStart(2, '0')}T10:00:00.000Z`);
const iso = (day) => at(day).toISOString();

/** A month with every kind of line: earlier-payout reversals, a balance owed both ways, a payout with no reference. */
const statement = () => ({
  month: '2026-10-01', salesPaise: 123_456, refundsPaise: 1000, gatewayFeesPaise: 2950, shippingPaise: 5000, payoutsPaise: 100_000,
  openingBalancePaise: -500, closingBalancePaise: 700,
  balanceMovements: [
    { kind: 'refund_shortfall', amountPaise: -500, balanceAfterPaise: -1000, orderNumber: '1001', at: at(3) },
    { kind: 'mystery', amountPaise: 1700, balanceAfterPaise: 700, orderNumber: null, at: at(4) },
  ],
  counts: { orders: 3, refunds: 1, shipments: 2 },
  payouts: [{ transferId: 'trf_1', amountPaise: 100_000, at: at(5) }, { transferId: '', amountPaise: 5, at: at(6) }],
  earlierPayoutReversals: [{ transferId: 'trf_old', amountPaise: 3000, at: at(7), payoutMonth: '2026-09' }],
  reconciliation: 'mismatch',
  differences: [{ kind: 'payout_amount', ref: 'trf_1', ourPaise: 100_000, reportPaise: 99_000 }, { kind: 'payout_total', ourPaise: 5 }],
});

const KINDS = ['sale', 'gateway_fee', 'gateway_fee_tax', 'refund', 'transfer', 'transfer_reversal', 'shipping_charge', 'adjustment', 'cod_remittance', 'other_kind'];
const LABEL = ['Sale', 'Gateway fee', 'GST on gateway fee', 'Refund', 'Payout', 'Payout reversed', 'Shipping charge', 'Adjustment', 'Cash on delivery remittance', 'other_kind'];
const lines = () => [
  ...KINDS.map((kind, i) => ({ id: i + 1, kind, orderNumber: '1001', ref: `r-${i}`, amountPaise: i - 3, at: at(8), counted: kind === 'sale' })),
  { id: 11, kind: 'adjustment', orderNumber: '=cmd()', ref: 'a,"b"', amountPaise: 1, at: at(9), counted: false },
];

test('a cell is never a formula, and a comma, quote or line break cannot break the row', () => {
  assert.equal(csvCell(-12), '-12', 'a number as it is');
  assert.equal(csvCell('-12'), "'-12", 'text starting with a formula sign is quoted out');
  for (const lead of ['=', '+', '-', '@', '\t', '\r']) assert.equal(csvCell(`${lead}1`).replace(/^"|"$/g, '').startsWith(`'${lead}`), true, JSON.stringify(lead));
  assert.equal(csvCell('pay-1'), 'pay-1', 'a sign inside the text is left alone');
  assert.equal(csvCell('a,b'), '"a,b"');
  assert.equal(csvCell('say "hi"'), '"say ""hi"""');
  assert.equal(csvCell('two\nlines'), '"two\nlines"');
  assert.equal(csvCell('x\ry'), '"x\ry"');
  assert.equal(csvCell(null), '');
  assert.equal(csvCell(undefined), '');
  assert.equal(csvCell('plain'), 'plain');
});

test('the CSV: totals with their signs, the balance from its ledger, counts, payouts and reversals, every line, every difference', () => {
  const csv = statementCsv({ businessName: 'Leafy Corner', statement: statement(), lines: lines(), payoutsIncludeShipping: false }).toString('utf8');
  const expected = [
    'Bhava settlement statement',
    'Business,Leafy Corner',
    'Month,2026-10',
    '',
    'Total,Amount (paise)',
    'Sales,123456',
    'Refunds,-1000',
    'Gateway fees,-2950',
    'Shipping charges,-5000',
    'Commission,0',
    'Payouts,-100000',
    'Reversals of earlier payouts,3000',
    'Paid out in all,-97000',
    '',
    'Balance with Bhava,Amount (paise),Balance after (paise),Order,Date',
    'Opening balance,-500',
    `Refund not covered by your transfer,-500,-1000,1001,${iso(3)}`,
    `mystery,1700,700,,${iso(4)}`,
    'Closing balance,700',
    '',
    'Counts,Number',
    'Orders,3',
    'Refunds,1',
    'Shipments,2',
    '',
    'Payout,Transfer reference,Amount (paise),Date',
    `Payout,trf_1,100000,${iso(5)}`,
    `Payout,,5,${iso(6)}`,
    `Reversal of an earlier payout (2026-09),trf_old,-3000,${iso(7)}`,
    '',
    'Line,Kind,Order,Reference,Amount (paise),Date,In this statement',
    ...KINDS.map((kind, i) => `${i + 1},${LABEL[i]},1001,r-${i},${i - 3},${iso(8)},${kind === 'sale' ? 'yes' : kind === 'shipping_charge' ? 'billed on invoice' : 'no'}`),
    `11,Adjustment,'=cmd(),"a,""b""",1,${iso(9)},no`,
    '',
    'Reconciliation,mismatch',
    'Difference,payout_amount,trf_1,100000,99000',
    'Difference,payout_total,,5,',
  ];
  assert.equal(csv, `${expected.join('\r\n')}\r\n`);
});

test('the CSV without earlier reversals or payouts: no reversal rows; shipping taken at payout is "no", not "billed on invoice"', () => {
  const s = { ...statement(), earlierPayoutReversals: undefined, payouts: [], differences: [], reconciliation: 'matched' };
  const csv = statementCsv({ businessName: 'Leafy Corner', statement: s, lines: lines(), payoutsIncludeShipping: true }).toString('utf8').split('\r\n');
  assert.equal(csv.some((r) => /earlier payout|Paid out in all/.test(r)), false);
  assert.deepEqual(csv.slice(csv.indexOf('Payout,Transfer reference,Amount (paise),Date'), csv.indexOf('Payout,Transfer reference,Amount (paise),Date') + 2), ['Payout,Transfer reference,Amount (paise),Date', '']);
  assert.ok(csv.includes(`7,Shipping charge,1001,r-6,3,${iso(8)},no`));
  assert.deepEqual(csv.slice(-3), ['', 'Reconciliation,matched', ''], 'no differences: nothing after the reconciliation');
  const empty = statementCsv({ businessName: 'Leafy Corner', statement: { ...s, earlierPayoutReversals: [] }, lines: [], payoutsIncludeShipping: true }).toString('utf8');
  assert.equal(empty.includes('Paid out in all'), false, 'an empty list of reversals is no reversals');
});

test('the PDF: every total with its sign, the balance owed each way, payouts and reversals, each difference; a wrapped label never runs into the next line', async () => {
  const { rows, meta, pieces } = pdfRows(await statementPdf({ businessName: 'Leafy Corner', statement: statement() }));
  assert.deepEqual(['Bhava', 'Settlement statement', 'Sales (3 orders)'].map((t) => pieces.find((p) => p.text === t)?.color), ['#3B2FC9', '#16152B', '#16152B'], 'the brand colours');
  assert.ok(meta.includes('Settlement statement 2026-10'), `title: ${meta}`);
  assert.equal(meta.filter((v) => v === 'Bhava').length, 3, 'author, creator and producer');
  assert.deepEqual(rows, [
    '*Bhava',
    '*Settlement statement',
    'Leafy Corner - October 2026',
    'Sales (3 orders) | Rs 1,234.56',
    'Refunds (1) | -Rs 10.00',
    'Gateway fees, at cost | -Rs 29.50',
    'Shipping charges, at cost (2 shipments) | -Rs 50.00',
    'Commission: Bhava takes no share of your sales | Rs 0.00',
    'Payouts to your bank account | -Rs 1,000.00',
    'Reversals of earlier payouts | Rs 30.00',
    'Paid out in all | -Rs 970.00',
    '*Balance with Bhava',
    'Opening balance | Rs 5.00 owed to Bhava',
    '2026-10-03  Refund not covered by your transfer (order  | -Rs 5.00',
    '1001)',
    '2026-10-04  mystery | Rs 17.00',
    '*Closing balance | *Rs 7.00 owed to you',
    '*Payouts',
    '2026-10-05  trf_1 | Rs 1,000.00',
    '2026-10-06  no reference | Rs 0.05',
    '2026-10-07  Reversal of an earlier payout (2026-09)  trf_old | -Rs 30.00',
    '*Reconciliation',
    'Differs from the provider reports. Each difference is listed below.',
    'payout_amount trf_1: ours Rs 1,000.00, report Rs 990.00',
    'payout_total: ours Rs 0.05, report Rs 0.00',
  ]);
});

test('the PDF with nothing paid out: says so; a zero balance is owed to you; each reconciliation state in words; at most 40 differences', async () => {
  const base = { ...statement(), payouts: [], earlierPayoutReversals: undefined, openingBalancePaise: 0, closingBalancePaise: 0, balanceMovements: [] };
  const matched = (await pdfRows(await statementPdf({ businessName: 'Leafy Corner', statement: { ...base, reconciliation: 'matched', differences: [] } }))).rows;
  assert.ok(matched.includes('No payouts this month.'));
  assert.ok(matched.includes('Opening balance | Rs 0.00 owed to you'));
  assert.ok(matched.includes('*Closing balance | *Rs 0.00 owed to you'));
  assert.equal(matched.some((r) => /earlier payout|Paid out in all/.test(r)), false);
  assert.ok(matched.includes('Matches the payment gateway\'s settlement report and the courier\'s charges.'));
  const pending = (await pdfRows(await statementPdf({ businessName: 'Leafy Corner', statement: { ...base, earlierPayoutReversals: [], reconciliation: 'pending', differences: [] } }))).rows;
  assert.ok(pending.includes('Not yet checked against the provider reports.'));
  assert.equal(pending.some((r) => /Paid out in all/.test(r)), false);

  const differences = (count) => Array.from({ length: count }, (_, i) => ({ kind: 'payout_amount', ref: `t${i}`, ourPaise: i, reportPaise: 0 }));
  const forty = pdfRows(await statementPdf({ businessName: 'Leafy Corner', statement: { ...base, reconciliation: 'mismatch', differences: differences(40) } }));
  assert.equal(forty.rows.filter((r) => r.startsWith('payout_amount t')).length, 40);
  assert.equal(forty.rows.some((r) => /more in the CSV/.test(r)), false, 'forty fit: nothing more to point to');
  const many = pdfRows(await statementPdf({ businessName: 'Leafy Corner', statement: { ...base, reconciliation: 'mismatch', differences: differences(43) } }));
  assert.equal(many.rows.filter((r) => r.startsWith('payout_amount t')).length, 40, 'the first 40 only');
  assert.ok(many.rows.includes('payout_amount t39: ours Rs 0.39, report Rs 0.00'));
  assert.ok(many.rows.includes('and 3 more in the CSV.'));
});
