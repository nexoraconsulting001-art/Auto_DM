// When the monthly settlement statement goes to the seller (PRD 5.12, F-83): only for a month that has ended; at once when it
// matches the provider reports; on the statement day, and not a millisecond before, when it differs or the report can't be had;
// never without both files; and once sent its figures stay while a pending check goes on. Stand-in provider, shared database.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createStorage } from '../../../src/platform/storage.js';
import { withTenant } from '../../../src/tenancy.js';
import { monthBounds } from '../../../src/modules/usage/meter.js';
import { createStatements } from '../../../src/modules/usage/statements.js';
import { setup } from '../../helpers.js';

const MONTH = '2026-10-01';
const DAY = 86_400_000;
let base = null;
let seq = 0;
after(() => base?.close?.());

/** A business on Bhava's payment path with a linked account, and a statements service whose settlement report answers `report()`. */
async function world(report, { storage = createStorage({ storageDriver: 'memory' }) } = {}) {
  base ??= await setup();
  const tenant = await base.platform.tenants.create({ slug: `send-${process.pid}-${++seq}`, name: `Send ${seq}` });
  const inBusiness = (fn) => withTenant(tenant, fn);
  await inBusiness(() => base.db.query(`INSERT INTO payment_settings (tenant_id, mode, linked_account_id) VALUES ($1, 'managed', $2)`, [tenant.id, `acc_${tenant.id}`]));
  const providers = { razorpay: { route: { settlementReport: async () => report() } } };
  const statements = createStatements({ db: base.db, providers, storage, now: () => new Date('2026-12-31T00:00:00Z') });
  const [{ day }] = await base.db.platform.query('SELECT COALESCE((SELECT statement_day FROM billing_settings LIMIT 1), 5) AS day');
  const due = new Date(+monthBounds(MONTH).end + (Number(day) - 1) * DAY);
  const run = (at, month = MONTH) => inBusiness(() => statements.run(month, { at: new Date(at) }));
  return { tenant, run, due, statements, inBusiness };
}

test('a statement is only for a closed month, given as its first day', async () => {
  const w = await world(async () => []);
  const end = monthBounds(MONTH).end;
  await assert.rejects(() => w.run(+end - 1), /after its month has ended/);
  const row = await w.run(+end);
  assert.ok(row, 'the first moment after the month is fine');
  for (const month of ['2026-10-02', '2026-10', 'x2026-10-01', '2026-10-01x']) await assert.rejects(() => w.run(+end, month), /YYYY-MM-01/, month);
});

test('matching the report it goes at once; differing, it waits for the statement day exactly', async () => {
  const matched = await world(async () => []);
  const row = await matched.run(+monthBounds(MONTH).end + 1000);
  assert.equal(row.reconciliation, 'matched');
  assert.ok(row.sent_at, 'sent at once');
  assert.ok(row.pdf_key && row.csv_key);

  const differs = await world(async () => [{ kind: 'transfer', settled: true, transferId: 'trf_theirs', amountPaise: 500 }]);
  let early = await differs.run(+differs.due - 1);
  assert.equal(early.reconciliation, 'mismatch');
  assert.equal(early.sent_at, null, 'not before the statement day');
  assert.deepEqual(early.reconciliation_details.differences.map((d) => [d.kind, d.ref, d.reportPaise]), [['payout_missing_here', 'trf_theirs', 500], ['payout_total', undefined, 500]], 'the payout and the total of the month, each a difference');
  early = await differs.run(+differs.due);
  assert.equal(+new Date(early.sent_at), +differs.due, 'on the statement day, whatever it says');
});

test('a report that can\'t be had: pending, sent on the statement day saying so, then checked again without changing its figures', async () => {
  let reachable = false;
  const w = await world(async () => {
    if (!reachable) throw Object.assign(new Error('down'), { kind: 'timeout' });
    return [];
  });
  let row = await w.run(+w.due - 1);
  assert.deepEqual([row.reconciliation, row.sent_at], ['pending', null]);
  assert.deepEqual(row.reconciliation_details.payments, { error: 'timeout' });
  row = await w.run(+w.due);
  assert.equal(row.reconciliation, 'pending');
  assert.equal(+new Date(row.sent_at), +w.due, 'the seller gets it on the day, saying it is not checked yet');
  const sentAt = row.sent_at;

  reachable = true;
  row = await w.run(+w.due + DAY);
  assert.equal(row.reconciliation, 'matched', 'the check goes on after it was sent');
  assert.equal(+new Date(row.sent_at), +new Date(sentAt), 'sent once');
  const again = await w.run(+w.due + 2 * DAY);
  assert.equal(again.id, row.id);
  assert.equal(again.reconciliation, 'matched', 'a sent statement that is checked is left as it is');
});

test('without storage there are no files, so nothing is sent', async () => {
  const w = await world(async () => [], { storage: null });
  const row = await w.run(+w.due + DAY);
  assert.equal(row.reconciliation, 'matched');
  assert.deepEqual([row.pdf_key, row.csv_key, row.sent_at], ['', '', null]);
  assert.equal(await w.inBusiness(() => w.statements.file(row.id, 'pdf')), null);
});
