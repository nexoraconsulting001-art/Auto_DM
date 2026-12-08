// Making an account part of the team, or resetting its password, ends the sessions it already had (PROMOTE-SESSIONS). A
// role is read on every request, so a session opened as a customer would otherwise gain the new role's powers, and a
// session opened with the old password would outlive the reset. The team invite already ends them (src/modules/team/
// invites.js); the server commands (npm run role, npm run tenant -- owner) and the review business go through the users repo.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { changeRole } from '../../../scripts/role.js';
import { setup } from '../../helpers.js';

const PHONE = '9000000077';

async function customerWithSessions(repos) {
  const user = await repos.users.create({ name: 'Shopper', phone: PHONE, password: 'shopper-pass', role: 'customer' });
  const cookie = await repos.sessions.create(user.id, 30, 'cookie');
  const bearer = await repos.sessions.create(user.id, 30, 'bearer');
  return { user, cookie, bearer };
}

async function liveSessions(db, tenantId, userId) {
  const [row] = await db.platform.query(
    'SELECT count(*)::int AS n FROM sessions WHERE tenant_id = $1 AND user_id = $2 AND revoked_at IS NULL AND expires_at > now()',
    [tenantId, userId],
  );
  return row.n;
}

test('npm run role -- <phone> owner ends the sessions the customer account had', async () => {
  const { db, repos, tenant } = await setup();
  const { user, cookie } = await customerWithSessions(repos);
  assert.equal(await repos.sessions.userIdFor(cookie), user.id);

  await changeRole(repos, { phone: PHONE, role: 'owner' });
  assert.equal((await repos.users.get(user.id)).role, 'owner');
  assert.equal(await repos.sessions.userIdFor(cookie), null, 'the customer cookie session does not carry over to the owner');
  assert.equal(await liveSessions(db, tenant.id, user.id), 0, 'no session of any kind is left');
});

test('a role change to the same role ends nothing', async () => {
  const { db, repos, tenant } = await setup();
  const owner = await repos.users.create({ name: 'Owner', phone: PHONE, password: 'owner-pass', role: 'owner' });
  const cookie = await repos.sessions.create(owner.id, 30, 'cookie');
  await repos.users.setRole(owner.id, 'owner');
  assert.equal(await repos.sessions.userIdFor(cookie), owner.id);
  assert.equal(await liveSessions(db, tenant.id, owner.id), 1);
});

test('npm run tenant -- owner on an existing account ends its sessions', async () => {
  const { db, repos, tenant } = await setup();
  const { user, cookie } = await customerWithSessions(repos);

  const owner = await repos.users.ensureOwner({ phone: PHONE, password: 'a-new-owner-pass' });
  assert.equal(owner.role, 'owner');
  assert.equal(await repos.sessions.userIdFor(cookie), null, 'promoted with a new password: the old sessions end');
  assert.equal(await liveSessions(db, tenant.id, user.id), 0);
  assert.ok(await repos.users.verify(PHONE, 'a-new-owner-pass'), 'the new password works');
});

test('ensureOwner on an owner whose password already matches ends nothing (it runs at every start)', async () => {
  const { db, repos, tenant } = await setup();
  const owner = await repos.users.ensureOwner({ phone: PHONE, password: 'owner-pass' });
  const cookie = await repos.sessions.create(owner.id, 30, 'cookie');

  await repos.users.ensureOwner({ phone: PHONE, password: 'owner-pass' });
  assert.equal(await repos.sessions.userIdFor(cookie), owner.id, 'a restart does not sign the owner out');
  assert.equal(await liveSessions(db, tenant.id, owner.id), 1);

  await repos.users.ensureOwner({ phone: PHONE, password: 'changed-owner-pass' });
  assert.equal(await repos.sessions.userIdFor(cookie), null, 'a changed owner password ends the old sessions');
});
