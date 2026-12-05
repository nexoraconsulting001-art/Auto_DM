// The billing file route behind a signed link (PRD 5.12): the owner's own session only (not staff, not an operator in the
// owner's account), each document in its own format, never cached, made once and served from private storage after that;
// and the payment page needs a live subscription.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { fileLink } from '../../../src/modules/billing/files.js';
import { billingFor } from '../../../src/modules/billing/index.js';
import { hashSessionToken } from '../../../src/repos/sessions.js';
import { addStaff, hit } from '../../p0/spec-p0/support.js';
import { pdfRows } from './pdf-rows.js';
import { openBilling } from './support.js';

/** A cookie session in the owner's account opened by an operator impersonating them, with write confirmed (as access.test.js). */
async function impersonatingCookie(w, shop) {
  const [operator] = await w.sql(`INSERT INTO platform_users (email, name, role) VALUES ($1, 'Meera', 'support') RETURNING id`, [`${crypto.randomUUID()}@team.example`]);
  const [owner] = await w.sql(`SELECT id FROM users WHERE tenant_id = $1 AND role = 'owner'`, [shop.tenant.id]);
  const [{ id: impersonationId }] = await w.sql(`INSERT INTO impersonation_sessions (tenant_id, operator_id, operator_name, owner_user_id, reason) VALUES ($1, $2, 'Meera', $3, 'ticket 9') RETURNING id`, [shop.tenant.id, operator.id, owner.id]);
  await w.sql(`UPDATE impersonation_sessions SET mode = 'write', write_confirmed_at = now() WHERE id = $1`, [impersonationId]);
  const token = crypto.randomBytes(32).toString('base64url');
  await w.sql(`INSERT INTO sessions (id, tenant_id, user_id, kind, expires_at, fresh_until, impersonation_id) VALUES ($1, $2, $3, 'cookie', now() + interval '30 minutes', now() + interval '10 minutes', $4)`,
    [hashSessionToken(token), shop.tenant.id, owner.id, impersonationId]);
  return `sid=${token}`;
}

test('the file behind a link: the owner only, each kind in its format, never cached, and made once then served as kept', async (t) => {
  const w = await openBilling(t);
  const shop = await w.business({ state: '29' });
  await shop.subscribe('t1');
  const [invoice] = await shop.invoices();
  const link = await shop.api('GET', `/billing/invoices/${invoice.id}/file`);
  assert.equal(link.status, 200, link.text);
  assert.equal(link.json.fileName, `${invoice.number.replace(/\//g, '-')}.pdf`);
  const open = (url, as = { token: shop.token }) => hit(w.app, url, { host: shop.host, ...as });

  const first = await open(link.json.fileUrl);
  assert.equal(first.status, 200);
  assert.equal(first.headers['cache-control'], 'private, no-store');
  assert.equal(first.headers['x-content-type-options'], 'nosniff');
  assert.equal(first.headers['content-disposition'], `attachment; filename="${invoice.number.replace(/\//g, '-')}.pdf"`);

  // Not the owner: a staff member with every permission, and an operator inside the owner's own account.
  const staff = await addStaff(w.app, shop, { permissions: ['catalog', 'orders', 'automations', 'analytics', 'customers', 'inbox'] });
  const refused = await open(link.json.fileUrl, { token: staff.token });
  assert.equal(refused.status, 403, 'staff');
  assert.match(refused.text, /Only the owner/);
  const operator = await open(link.json.fileUrl, { cookie: await impersonatingCookie(w, shop) });
  assert.equal(operator.status, 401, 'an operator session in the owner account is no session outside the API');
  assert.notEqual(operator.headers['content-type'], 'application/pdf');

  // Shapes the route does not serve: an invoice as CSV, an id that is not a number, a kind that is not one.
  const signedFor = (path) => link.json.fileUrl.replace(`/billing/files/invoices/${invoice.id}`, path);
  for (const url of [link.json.fileUrl.replace('format=pdf', 'format=csv'), signedFor(`/billing/files/invoices/${invoice.id}x`), signedFor('/billing/files/invoices/1234567890123456789'), signedFor(`/billing/files/receipts/${invoice.id}`)]) {
    const res = await open(url);
    assert.equal(res.status, 404, url);
  }
  assert.equal((await open(link.json.fileUrl.replace('format=pdf', 'format=xml'))).status, 200, 'any other format is the PDF it was signed for');

  // Made once: the kept file is what is served next time, until storage has lost it.
  const [kept] = await shop.invoices();
  const storage = w.app.ctx.platform.storage;
  await storage.put(kept.file_key, Buffer.from('%PDF-kept'), 'application/pdf');
  assert.equal((await open(link.json.fileUrl)).text, '%PDF-kept');
  await storage.remove(kept.file_key);
  const again = await open(link.json.fileUrl);
  assert.equal(again.raw.subarray(0, 5).toString(), '%PDF-');
  assert.notEqual(again.text, '%PDF-kept');

  // A link for an invoice of this business that does not exist.
  const ghost = shop.in(() => fileLink(billingFor(w.app.ctx).secret, { kind: 'invoices', id: 999_999 }));
  assert.equal((await open(ghost.fileUrl)).status, 404);
});

test('a statement as PDF and CSV behind its link, named by its month, kept once made; another business\'s statement is not found', async (t) => {
  const w = await openBilling(t);
  const shop = await w.business({ state: '29' });
  const other = await w.business({ state: '29' });
  await w.sql(`UPDATE tenants SET legal_name = 'Leafy Corner LLP' WHERE id = $1`, [shop.tenant.id]);
  const [row] = await w.sql(
    `INSERT INTO settlement_statements (tenant_id, month, sales_paise, payouts_paise, opening_balance_paise, closing_balance_paise, balance_movements_paise, counts, payouts, reconciliation)
     VALUES ($1, '2026-10-01', 123456, 100000, 0, 0, 0, '{"orders": 3}', '[{"transferId": "trf_1", "amountPaise": 100000, "at": "2026-10-05T10:00:00.000Z"}]', 'matched') RETURNING id`,
    [shop.tenant.id],
  );
  assert.equal((await other.api('GET', `/billing/statements/${row.id}/file?format=pdf`)).status, 404, 'not another business\'s');

  const pdfLink = await shop.api('GET', `/billing/statements/${row.id}/file?format=pdf`);
  assert.equal(pdfLink.status, 200, pdfLink.text);
  assert.equal(pdfLink.json.fileName, 'statement-2026-10.pdf');
  const pdf = await hit(w.app, pdfLink.json.fileUrl, { host: shop.host, token: shop.token });
  assert.equal(pdf.status, 200);
  assert.equal(pdf.headers['content-type'], 'application/pdf');
  assert.equal(pdf.headers['content-disposition'], 'attachment; filename="statement-2026-10.pdf"');
  assert.equal(pdf.raw.subarray(0, 5).toString(), '%PDF-');
  assert.ok(pdfRows(pdf.raw).rows.includes('Leafy Corner LLP  2026-10'), 'the legal name and the month (R22-BILL-3)');

  const csvLink = await shop.api('GET', `/billing/statements/${row.id}/file?format=csv`);
  assert.equal(csvLink.json.fileName, 'statement-2026-10.csv');
  const csv = await hit(w.app, csvLink.json.fileUrl, { host: shop.host, token: shop.token });
  assert.equal(csv.status, 200);
  assert.equal(csv.headers['content-type'], 'text/csv; charset=utf-8');
  assert.equal(csv.headers['content-disposition'], 'attachment; filename="statement-2026-10.csv"');
  assert.ok(csv.text.startsWith('Month,2026-10-01\nSales (paise),123456\n'), csv.text.slice(0, 80));
  assert.ok(csv.text.includes('\ntrf_1,100000,2026-10-05T10:00:00.000Z\n'));
  assert.equal((await hit(w.app, pdfLink.json.fileUrl.replace('format=pdf', 'format=csv'), { host: shop.host, token: shop.token })).status, 403, 'a PDF link does not open the CSV');

  const [stored] = await w.sql('SELECT pdf_key, csv_key FROM settlement_statements WHERE id = $1', [row.id]);
  assert.ok(stored.pdf_key.startsWith(`t/${shop.tenant.id}/billing/statements/`) && stored.pdf_key.endsWith('.pdf'));
  assert.ok(stored.csv_key.startsWith(`t/${shop.tenant.id}/billing/statements/`) && stored.csv_key.endsWith('.csv'));
  const storage = w.app.ctx.platform.storage;
  await storage.put(stored.csv_key, Buffer.from('kept,csv\n'), 'text/csv');
  assert.equal((await hit(w.app, csvLink.json.fileUrl, { host: shop.host, token: shop.token })).text, 'kept,csv\n');
  await storage.remove(stored.csv_key);
  assert.ok((await hit(w.app, csvLink.json.fileUrl, { host: shop.host, token: shop.token })).text.startsWith('Month,2026-10-01\n'), 'made again when storage lost it');
});

test('the payment page needs a live subscription: Free and cancelled have none to pay', async (t) => {
  const w = await openBilling(t);
  const shop = await w.business({ state: '29' });
  let res = await shop.api('POST', '/billing/payment-method');
  assert.deepEqual([res.status, res.json.code, res.json.details?.reason ?? res.json.reason], [409, 'conflict', 'needs_subscription'], res.text);
  await shop.subscribe('t1');
  res = await shop.api('POST', '/billing/payment-method');
  assert.equal(res.status, 200, res.text);
  assert.match(res.json.url, /^https:\/\//);
  assert.equal(res.json.expiresAt, null);
  await w.sql(`UPDATE subscriptions SET status = 'cancelled' WHERE tenant_id = $1`, [shop.tenant.id]);
  res = await shop.api('POST', '/billing/payment-method');
  assert.equal(res.status, 409, 'a cancelled subscription has nothing to pay');
});
