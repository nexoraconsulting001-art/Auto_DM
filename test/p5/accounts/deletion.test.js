// "Delete my account" (PRD 10.6, Apple 5.1.1(v)): audited, ops told, a timeline shown, every session ended; signing in
// again cancels it, and when it falls due the person is gone. The only owner of a working business is refused, and a
// request that falls due while the person is still that is held, not completed (provisional decision 2026-12-04).
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { tokenHash } from '../../../src/contracts/accounts.js';
import { withTenant } from '../../../src/tenancy.js';
import { accountsFor } from '../../../src/modules/accounts/index.js';
import { accountsApp, call, codeSignIn, freshIp, otherBusiness, random10, testDevice, typedAccount } from './support.js';

let app;
before(async () => {
  app = await accountsApp();
});
after(() => app?.close());

const reset = async () => {
  await app.db.platform.query(`UPDATE seller_login_codes SET created_at = created_at - interval '31 seconds'`);
  await app.db.platform.query('DELETE FROM rate_limit_hits');
};

test('P-26: Delete my account writes the request to the audit log of every business, tells ops, shows a timeline and ends every session', async () => {
  const phone = random10();
  const second = await otherBusiness(app, 'Second Shop');
  await typedAccount(app, app.tenant, { phone, role: 'staff', permissions: ['orders'] });
  await typedAccount(app, second, { phone, role: 'owner' });
  await typedAccount(app, second, { name: 'Co Owner', phone: random10(), role: 'owner' });
  const session = await codeSignIn(app, { phone, tenantId: app.tenant.id, device: testDevice('Deleting phone') });
  await reset();
  const web = await codeSignIn(app, { phone, transport: 'cookie', tenantId: second.id });

  const refused = await call(app, '/api/v1/auth/delete-account', { method: 'POST', headers: session.auth, body: { confirm: 'delete' } });
  assert.equal(refused.status, 400, 'it has to be typed in capitals');
  const asked = await call(app, '/api/v1/auth/delete-account', { method: 'POST', headers: session.auth, body: { confirm: 'DELETE' } });
  assert.equal(asked.status, 202);
  assert.equal(asked.json.status, 'requested');
  const days = (Date.parse(asked.json.dueAt) - Date.parse(asked.json.requestedAt)) / 86_400_000;
  assert.ok(days > 29.9 && days < 30.1, 'due in 30 days');

  for (const tenant of [app.tenant, second]) {
    const [audit] = await withTenant(tenant, () => app.db.query(`SELECT actor, details FROM audit_log WHERE tenant_id = $1 AND action = 'account.deletion_requested'`, [tenant.id]));
    assert.ok(audit, `audited in ${tenant.name}`);
    assert.equal(JSON.stringify(audit).includes(phone), false);
    const [alert] = await withTenant(tenant, () => app.db.query(`SELECT audience, severity, message FROM alerts WHERE tenant_id = $1 AND kind = 'account.deletion_requested'`, [tenant.id]));
    assert.equal(alert.audience, 'ops', 'ops are told');
    assert.equal(alert.message.includes(phone), false);
  }

  assert.equal((await call(app, '/api/v1/orders', { headers: session.auth })).status, 401, 'the app is signed out');
  assert.equal((await call(app, '/api/v1/auth/me', { headers: { cookie: web.cookie } })).status, 401, 'and the console');
  assert.equal((await call(app, '/api/v1/auth/refresh', { method: 'POST', body: { refreshToken: session.refreshToken }, ip: freshIp() })).status, 401);

  // Asking twice keeps one request; signing in again cancels it.
  await reset();
  const back = await codeSignIn(app, { phone, tenantId: app.tenant.id });
  const [cancelled] = await app.db.platform.query(`SELECT status FROM account_deletion_requests ORDER BY id DESC LIMIT 1`);
  assert.equal(cancelled.status, 'cancelled');
  const again = await call(app, '/api/v1/auth/delete-account', { method: 'POST', headers: back.auth, body: { confirm: 'DELETE' } });
  assert.equal(again.status, 202);
  await reset();
  const third = await codeSignIn(app, { phone, tenantId: app.tenant.id });
  await app.db.platform.query(`UPDATE account_deletion_requests SET status = 'requested' WHERE id = (SELECT max(id) FROM account_deletion_requests)`);
  const twice = await call(app, '/api/v1/auth/delete-account', { method: 'POST', headers: third.auth, body: { confirm: 'DELETE' } });
  assert.equal(twice.json.requestedAt, (await app.db.platform.query(`SELECT requested_at FROM account_deletion_requests WHERE status = 'requested'`))[0].requested_at.toISOString());

  // Deleting needs a fresh re-auth.
  await reset();
  const stale = await codeSignIn(app, { phone, tenantId: app.tenant.id });
  await app.db.platform.query('UPDATE sessions SET fresh_until = NULL WHERE id = $1', [tokenHash(stale.accessToken)]);
  assert.equal((await call(app, '/api/v1/auth/delete-account', { method: 'POST', headers: stale.auth, body: { confirm: 'DELETE' } })).json.code, 'reauth_required');
});

test('the only owner of a working business is refused with what to do, and nothing is asked or ended', async () => {
  const phone = random10();
  const own = await otherBusiness(app, 'Only Mine Shop');
  await typedAccount(app, app.tenant, { phone, role: 'staff', permissions: ['orders'] });
  await typedAccount(app, own, { phone, role: 'owner' });
  await reset();
  const session = await codeSignIn(app, { phone, tenantId: app.tenant.id });
  const before = (await app.db.platform.query('SELECT count(*)::int AS n FROM account_deletion_requests'))[0].n;

  const refused = await call(app, '/api/v1/auth/delete-account', { method: 'POST', headers: session.auth, body: { confirm: 'DELETE' } });
  assert.equal(refused.status, 409);
  assert.equal(refused.json.code, 'conflict');
  assert.equal(refused.json.reason, 'account.sole_owner');
  assert.match(refused.json.error, /only owner of Only Mine Shop/);
  assert.match(refused.json.error, /make another team member an owner/i, 'tells them to hand the business over');
  assert.match(refused.json.error, /close the business, which ends its billing/i, 'or to have it closed');
  assert.equal((await app.db.platform.query('SELECT count(*)::int AS n FROM account_deletion_requests'))[0].n, before, 'no request is made');
  assert.equal((await call(app, '/api/v1/auth/me', { headers: session.auth })).status, 200, 'still signed in');
  const audit = await withTenant(own, () => app.db.query(`SELECT 1 FROM audit_log WHERE tenant_id = $1 AND action LIKE 'account.deletion%'`, [own.id]));
  assert.deepEqual(audit, []);

  // Another owner on the team: the request goes ahead.
  const coOwner = await typedAccount(app, own, { name: 'Co Owner', phone: random10(), role: 'owner' });
  assert.equal((await call(app, '/api/v1/auth/delete-account', { method: 'POST', headers: session.auth, body: { confirm: 'DELETE' } })).status, 202);
  await reset();
  const back = await codeSignIn(app, { phone, tenantId: app.tenant.id }); // signing in again cancels it

  // Only owner again, but the business is closed: allowed.
  await app.db.platform.query('UPDATE users SET removed_at = now() WHERE tenant_id = $1 AND id = $2', [own.id, coOwner]);
  assert.equal((await call(app, '/api/v1/auth/delete-account', { method: 'POST', headers: back.auth, body: { confirm: 'DELETE' } })).status, 409, 'the only owner again');
  await app.db.platform.query(`UPDATE tenants SET status = 'closed' WHERE id = $1`, [own.id]);
  assert.equal((await call(app, '/api/v1/auth/delete-account', { method: 'POST', headers: back.auth, body: { confirm: 'DELETE' } })).status, 202, 'a closed business keeps nobody');
  await app.db.platform.query(`UPDATE account_deletion_requests SET status = 'cancelled' WHERE status = 'requested'`);
});

test('a request that falls due while the person is the only owner of a working business is held, not completed; once the business is closed it is carried out', async () => {
  const phone = random10();
  const own = await otherBusiness(app, 'Sole Owner Shop');
  await typedAccount(app, app.tenant, { phone, role: 'staff', permissions: ['orders'] });
  const mine = await typedAccount(app, own, { phone, role: 'owner' });
  const coOwner = await typedAccount(app, own, { name: 'Co Owner', phone: random10(), role: 'owner' });
  await reset();
  const session = await codeSignIn(app, { phone, tenantId: app.tenant.id });
  assert.equal((await call(app, '/api/v1/auth/delete-account', { method: 'POST', headers: session.auth, body: { confirm: 'DELETE' } })).status, 202);
  // The other owner leaves during the grace period.
  await app.db.platform.query('UPDATE users SET removed_at = now() WHERE tenant_id = $1 AND id = $2', [own.id, coOwner]);
  await app.db.platform.query(`UPDATE account_deletion_requests SET due_at = now() - interval '1 minute', requested_at = now() - interval '31 days' WHERE status = 'requested'`);

  assert.equal(await accountsFor(app.ctx).deletion.carryOut(), 0, 'nothing is completed');
  const [held] = await app.db.platform.query(`SELECT status, completed_at, held_at, held_reason, due_at FROM account_deletion_requests ORDER BY id DESC LIMIT 1`);
  assert.equal(held.status, 'requested', 'not marked completed');
  assert.equal(held.completed_at, null);
  assert.equal(held.held_reason, 'sole_owner');
  assert.ok(held.held_at);
  assert.ok(held.due_at > new Date(), 'looked at again later');
  assert.equal((await app.db.platform.query(`SELECT 1 FROM person_identities WHERE subject = $1`, [`+91${phone}`])).length, 1, 'nothing about the person is removed');
  const [ownerRow] = await app.db.platform.query('SELECT removed_at, name, phone FROM users WHERE tenant_id = $1 AND id = $2', [own.id, mine]);
  assert.deepEqual([ownerRow.removed_at, ownerRow.phone], [null, phone]);
  assert.equal((await app.db.platform.query(`SELECT 1 FROM users WHERE tenant_id = $1 AND phone = $2 AND removed_at IS NULL`, [app.tenant.id, phone])).length, 1, 'team accounts elsewhere stay too');
  const [alert] = await withTenant(own, () => app.db.query(`SELECT audience, severity FROM alerts WHERE tenant_id = $1 AND kind = 'account.deletion_held'`, [own.id]));
  assert.deepEqual([alert.audience, alert.severity], ['ops', 'critical']);
  const [audit] = await withTenant(own, () => app.db.query(`SELECT details FROM audit_log WHERE tenant_id = $1 AND action = 'account.deletion_held'`, [own.id]));
  assert.equal(audit.details.reason, 'sole_owner');

  // The business is closed (its billing ends): the request is carried out, the owner row included.
  await app.db.platform.query(`UPDATE tenants SET status = 'closed' WHERE id = $1`, [own.id]);
  await app.db.platform.query(`UPDATE account_deletion_requests SET due_at = now() - interval '1 minute' WHERE status = 'requested'`);
  assert.equal(await accountsFor(app.ctx).deletion.carryOut(), 1);
  const [request] = await app.db.platform.query(`SELECT status, completed_at, held_reason FROM account_deletion_requests ORDER BY id DESC LIMIT 1`);
  assert.equal(request.status, 'completed');
  assert.ok(request.completed_at);
  assert.equal(request.held_reason, null);
  assert.deepEqual(await app.db.platform.query(`SELECT 1 FROM person_identities WHERE subject = $1`, [`+91${phone}`]), []);
  const staff = await app.db.platform.query('SELECT removed_at, name, phone FROM users WHERE tenant_id = $1 AND person_id IS NOT NULL AND name = $2', [app.tenant.id, 'Deleted account']);
  assert.ok(staff.length >= 1 && staff.every((u) => u.removed_at && !u.phone.includes(phone)));
  const [gone] = await app.db.platform.query('SELECT removed_at, name, phone FROM users WHERE tenant_id = $1 AND id = $2', [own.id, mine]);
  assert.ok(gone.removed_at);
  assert.equal(gone.name, 'Deleted account');
  assert.equal(gone.phone.includes(phone), false);
  const [deleted] = await withTenant(own, () => app.db.query(`SELECT 1 FROM audit_log WHERE tenant_id = $1 AND action = 'account.deleted'`, [own.id]));
  assert.ok(deleted);
  assert.equal(await accountsFor(app.ctx).deletion.carryOut(), 0, 'nothing more is due');
});
