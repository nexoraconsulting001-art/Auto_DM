// Bhava's own documents to a business as files (PRD 5.12): the signed link that opens one business's file and no other, the
// invoice and credit note PDF with every figure, and the settlement statement as CSV and PDF. Pure: no database, no server.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FILE_LINK_MS, balanceOf, fileLink, fileLinkValid, fileNameOf, invoicePdf, statementCsv, statementPdf } from '../../../src/modules/billing/files.js';
import { withTenant } from '../../../src/tenancy.js';
import { pdfRows } from './pdf-rows.js';

const SECRET = 'file-link-secret';
const NOW = Date.parse('2026-11-05T10:00:00.000Z');
const PRIMARY = '#3B2FC9';
const INK = '#16152B';
const MUTED = '#5B5A6E';

const linkOf = (business, doc, now = NOW) => withTenant({ id: business }, () => fileLink(SECRET, doc, now));
const queryOf = (fileUrl) => Object.fromEntries(new URL(fileUrl, 'https://x.test').searchParams);
const valid = (business, args, now = NOW, secret = SECRET) => withTenant({ id: business }, () => fileLinkValid(secret, args, now));

test('a file link opens only this business\'s document, in this format, until it runs out', () => {
  const link = linkOf(5, { kind: 'invoice', id: '9' });
  const q = queryOf(link.fileUrl);
  assert.match(link.fileUrl, /^\/billing\/files\/invoice\/9\?format=pdf&exp=\d+&sig=[\w-]+$/);
  const exp = Math.floor((NOW + FILE_LINK_MS) / 1000);
  assert.equal(Number(q.exp), exp);
  assert.equal(link.expiresAt, new Date(exp * 1000).toISOString());
  assert.equal(FILE_LINK_MS, 5 * 60_000, 'five minutes');
  const args = { kind: 'invoice', id: 9, format: 'pdf', exp: q.exp, sig: q.sig };

  assert.equal(valid(5, args), true);
  assert.equal(valid(5, args, exp * 1000), true, 'good up to its last second');
  assert.equal(valid(5, args, exp * 1000 + 1), false, 'and not after');
  assert.equal(valid(6, args), false, 'another business cannot use it');
  assert.equal(valid(5, { ...args, id: 10 }), false, 'nor for another document');
  assert.equal(valid(5, { ...args, kind: 'statement' }), false);
  assert.equal(valid(5, { ...args, format: 'csv' }), false, 'nor in another format');
  assert.equal(valid(5, { ...args, exp: String(exp + 600) }), false, 'a later expiry is not signed');
  assert.equal(valid(5, args, NOW, 'another-secret'), false);
  assert.equal(valid(5, { ...args, exp: `${exp}.5` }), false);
  assert.equal(valid(5, { ...args, exp: 'soon' }), false);
  for (const sig of [undefined, null, 42, ['x'], `${q.sig}x`, q.sig.slice(1), 'a'.repeat(101)]) assert.equal(valid(5, { ...args, sig }), false, `sig ${JSON.stringify(sig)}`);

  const csv = linkOf(5, { kind: 'statement', id: 3, format: 'csv' });
  const c = queryOf(csv.fileUrl);
  assert.equal(c.format, 'csv');
  assert.equal(valid(5, { kind: 'statement', id: 3, format: 'csv', exp: c.exp, sig: c.sig }), true);
});

test('a file name keeps letters, digits and dashes only; a negative balance is owed to Bhava', () => {
  assert.equal(fileNameOf('BH/26-27/00001', 'pdf'), 'BH-26-27-00001.pdf');
  assert.equal(fileNameOf('a  b//c', 'csv'), 'a-b-c.csv', 'a run of other characters is one dash');
  assert.deepEqual(balanceOf('-250'), { amountPaise: 250, owedTo: 'bhava' });
  assert.deepEqual(balanceOf(0), { amountPaise: 0, owedTo: 'business' });
  assert.deepEqual(balanceOf(99), { amountPaise: 99, owedTo: 'business' });
});

const creditNote = () => ({
  doc_type: 'credit_note', number: 'BH/26-27/00007', issued_at: '2026-11-05T20:00:00.000Z', place_of_supply: '07', period_start: '2026-11-01', period_end: '2026-11-30',
  seller: { legalName: 'Bhava Commerce Private Limited', gstin: '29ABCDE1234F1Z5', address: 'Bengaluru', stateCode: '29' }, buyer: { legalName: 'Leafy LLP', stateCode: '07' },
  taxable_paise: '34930', cgst_paise: '0', sgst_paise: '0', igst_paise: '6287', total_paise: '41217', reason: 'Plan cancelled',
});
const planLine = { description: 'Tier 1 plan, monthly', discount_paise: '14970', sac: '998314', quantity: 1, taxable_paise: '34930', cgst_paise: '0', sgst_paise: '0', igst_paise: '6287' };

test('a credit note PDF: against its invoice, both parties, the period, each line with its offer and tax, IGST, total credited, the reason', async () => {
  const pdf = pdfRows(await invoicePdf({ doc: creditNote(), lines: [planLine], original: { number: 'BH/26-27/00001', issued_at: '2026-10-01T05:00:00.000Z' } }));
  assert.deepEqual(pdf.rows, [
    'Bhava',
    'Credit note',
    'No. BH/26-27/00007   Date 06 Nov 2026',
    'Against invoice BH/26-27/00001 of 01 Oct 2026',
    'FROM | BILLED TO',
    'Bhava Commerce Private Limited | Leafy LLP',
    'GSTIN 29ABCDE1234F1Z5 | State code 07',
    'Bengaluru',
    'State code 29',
    'Place of supply: 07',
    'Period: 2026-11-01 to 2026-11-30',
    'Item | Qty | Taxable | Tax | Amount',
    'Tier 1 plan, monthly (less Rs 149.70 offer)  SAC  | 1 | Rs 349.30 | Rs 62.87 | Rs 412.17',
    '998314',
    'Taxable value | Rs 349.30',
    'IGST | Rs 62.87',
    'Total credited | Rs 412.17',
    'Reason: Plan cancelled',
    'Bhava takes no commission on your sales. Charges passed through are at cost.',
  ]);
  assert.equal(pdf.meta.filter((v) => v === 'Bhava').length, 4, 'title, author, creator and producer');
  const colour = (text) => pdf.pieces.find((p) => p.text === text)?.color;
  assert.deepEqual(['Bhava', 'Credit note', 'Place of supply: 07', 'Leafy LLP', 'Bengaluru', 'Rs 412.17'].map(colour), [PRIMARY, INK, MUTED, INK, MUTED, INK], 'Bhava\'s colours');
  assert.deepEqual(pdf.strokes, ['#D9D7CF']);
  // The figures sit in their columns, left to right, and the title on the right.
  const row = pdf.pieces.filter((p) => ['1', 'Rs 349.30', 'Rs 62.87', 'Rs 412.17'].includes(p.text) && p.y === pdf.pieces.find((q) => q.text === '1').y);
  assert.deepEqual(row.map((p) => p.text), ['1', 'Rs 349.30', 'Rs 62.87', 'Rs 412.17']);
  assert.ok(row.every((p, i) => i === 0 || p.x > row[i - 1].x));
  assert.ok(pdf.pieces.find((p) => p.text === 'Credit note').x > 400, 'the document title is on the right');
  assert.ok(pdf.pieces.find((p) => p.text === 'Leafy LLP').x > 300, 'the buyer is in the right column');
});

test('a same-state tax invoice: CGST and SGST, "Total", nothing for what it lacks; forty lines run onto a second page', async () => {
  const doc = {
    doc_type: 'invoice', number: 'BH/26-27/00002', issued_at: '2026-11-05T05:00:00.000Z', place_of_supply: '29', seller: { legalName: 'Bhava' }, buyer: {},
    taxable_paise: 20000, cgst_paise: 1800, sgst_paise: 1800, igst_paise: 0, total_paise: 23600, reason: '',
  };
  const line = { description: 'WhatsApp', discount_paise: 0, sac: '', quantity: 2, taxable_paise: 20000, cgst_paise: 1800, sgst_paise: 1800, igst_paise: 0 };
  const one = pdfRows(await invoicePdf({ doc, lines: [line] }));
  assert.deepEqual(one.rows, [
    'Bhava',
    'Tax invoice',
    'No. BH/26-27/00002   Date 05 Nov 2026',
    'FROM | BILLED TO',
    'Bhava',
    'Place of supply: 29',
    'Item | Qty | Taxable | Tax | Amount',
    'WhatsApp | 2 | Rs 200.00 | Rs 36.00 | Rs 236.00',
    'Taxable value | Rs 200.00',
    'CGST | Rs 18.00',
    'SGST | Rs 18.00',
    'Total | Rs 236.00',
    'Bhava takes no commission on your sales. Charges passed through are at cost.',
  ]);
  assert.equal(one.pages, 1);
  assert.equal(pdfRows(await invoicePdf({ doc: { ...doc, doc_type: 'proforma', seller: undefined, buyer: undefined }, lines: [line] })).rows[1], 'Invoice', 'an unknown kind is an "Invoice"');

  const many = pdfRows(await invoicePdf({ doc, lines: Array.from({ length: 40 }, (_, i) => ({ ...line, description: `Line ${i + 1}` })) }));
  assert.equal(many.pages, 2);
  const lineRows = many.pieces.filter((p) => /^Line \d+$/.test(p.text));
  assert.deepEqual(lineRows.map((p) => p.text), Array.from({ length: 40 }, (_, i) => `Line ${i + 1}`), 'every line, in order');
  assert.equal(lineRows.filter((p) => p.page === 1).length, 25, 'a page holds 25 one-line items');
  const gaps = lineRows.slice(1).map((p, i) => [p, lineRows[i]]).filter(([p, q]) => p.page === q.page).map(([p, q]) => Math.round(Math.abs(p.y - q.y)));
  assert.ok(gaps.every((g) => g === 20), `each line 14 high plus 6 apart: ${[...new Set(gaps)]}`);
  assert.ok(many.rows.includes('Total | Rs 236.00'));
});

const statementRow = () => ({
  month: '2026-10-01', sales_paise: '123456', refunds_paise: '1000', gateway_fees_paise: '2950', shipping_paise: '5000', commission_paise: '0', payouts_paise: '100000',
  opening_balance_paise: '-500', closing_balance_paise: '700', counts: { orders: 3, refunds: 1, shipments: 2 }, reconciliation: 'matched',
  balance_movements: [
    { kind: 'refund_shortfall', amountPaise: -500, balanceAfterPaise: -1000, orderNumber: '1001', at: '2026-10-03T10:00:00.000Z' },
    { kind: 'mystery', amountPaise: 1700, balanceAfterPaise: 700, at: '2026-10-04T10:00:00.000Z' },
  ],
  payouts: [{ transferId: 'trf_1', amountPaise: 100_000, at: '2026-10-05T10:00:00.000Z' }, { transferId: 'trf_old', amountPaise: 3000, at: '2026-10-07T10:00:00.000Z', reversalOf: '2026-09' }],
});

test('the statement CSV: every figure, the balance from its ledger, each payout and each reversal of an earlier one', () => {
  assert.equal(statementCsv(statementRow()).toString('utf8'), [
    'Month,2026-10-01',
    'Sales (paise),123456',
    'Refunds (paise),1000',
    'Gateway fees at cost (paise),2950',
    'Shipping at cost (paise),5000',
    'Commission (paise),0',
    'Payouts (paise),100000',
    'Reversals of earlier payouts (paise),3000',
    'Paid out in all (paise),97000',
    'Orders,3',
    'Refunds,1',
    'Shipments,2',
    'Reconciliation,matched',
    '',
    'Balance with Bhava,Amount (paise),Balance after (paise),Order,At',
    'Opening balance (paise),-500',
    'Refund not covered by your transfer,-500,-1000,1001,2026-10-03T10:00:00.000Z',
    'mystery,1700,700,,2026-10-04T10:00:00.000Z',
    'Closing balance (paise),700',
    '',
    'Payout transfer,Amount (paise),At',
    'trf_1,100000,2026-10-05T10:00:00.000Z',
    'Reversal of an earlier payout (2026-09) trf_old,-3000,2026-10-07T10:00:00.000Z',
    '',
  ].join('\n'));
  const bare = statementCsv({ ...statementRow(), counts: null, balance_movements: null, payouts: [{ transferId: 'trf,"2"', amountPaise: 5, at: 'x' }] }).toString('utf8').split('\n');
  assert.deepEqual(bare.slice(6, 10), ['Payouts (paise),100000', 'Orders,0', 'Refunds,0', 'Shipments,0'], 'no reversals: no reversal rows; no counts: 0');
  assert.deepEqual(bare.slice(-6), ['Opening balance (paise),-500', 'Closing balance (paise),700', '', 'Payout transfer,Amount (paise),At', '"trf,""2""",5,x', ''], 'no movements; a comma or quote is escaped');
});

test('the statement PDF: every figure, the balance owed each way with its movements, each payout and reversal', async () => {
  const pdf = pdfRows(await statementPdf(statementRow(), 'Leafy LLP'));
  assert.deepEqual(pdf.rows, [
    'Bhava',
    'Settlement statement',
    'Leafy LLP  2026-10',
    'Sales (3 orders) | Rs 1,234.56',
    'Refunds (1) | Rs 10.00',
    'Gateway fees, at cost | Rs 29.50',
    'Shipping, at cost (2 shipments) | Rs 50.00',
    'Bhava commission | Rs 0.00',
    'Payouts | Rs 1,000.00',
    'Reversals of earlier payouts | -Rs 30.00',
    'Paid out in all | Rs 970.00',
    'Balance with Bhava',
    'Opening balance | Rs 5.00 owed to Bhava',
    'Refund not covered by your transfer (order 1001)  03 Oct 2026 | -Rs 5.00',
    'mystery  04 Oct 2026 | +Rs 17.00',
    'Closing balance | Rs 7.00 owed to you',
    'Payouts',
    'trf_1  05 Oct 2026 | Rs 1,000.00',
    'Reversal of an earlier payout (2026-09)  trf_old  07 Oct 2026 | -Rs 30.00',
    "Reconciled against the payment gateway's settlement report: matched.",
  ]);
  assert.deepEqual(['Bhava', 'Settlement statement', 'Balance with Bhava', 'Payouts | Rs 1,000.00'].map((t) => pdf.pieces.find((p) => p.text === t.split(' | ')[0])?.color), [PRIMARY, INK, MUTED, INK]);

  const back = { ...statementRow(), payouts_paise: '1000', counts: undefined, opening_balance_paise: '0', balance_movements: undefined, payouts: [{ transferId: 'r', amountPaise: 3000, at: '2026-10-07T10:00:00.000Z', reversalOf: '2026-09' }] };
  const rows = pdfRows(await statementPdf(back, 'Leafy LLP')).rows;
  assert.ok(rows.includes('Paid out in all | -Rs 20.00'), 'more reversed than paid out this month is negative');
  assert.ok(rows.includes('Sales (0 orders) | Rs 1,234.56') && rows.includes('Refunds (0) | Rs 10.00') && rows.includes('Shipping, at cost (0 shipments) | Rs 50.00'));
  assert.ok(rows.includes('Opening balance | Rs 0.00 owed to you'));

  const long = { ...statementRow(), payouts: Array.from({ length: 60 }, (_, i) => ({ transferId: `trf_${i}`, amountPaise: i, at: '2026-10-05T10:00:00.000Z' })) };
  const paged = pdfRows(await statementPdf(long, 'Leafy LLP'));
  assert.equal(paged.pages, 2, 'sixty payouts run onto a second page');
  assert.equal(paged.pieces.filter((p) => /^trf_\d+ {2}05 Oct 2026$/.test(p.text)).length, 60);
});
