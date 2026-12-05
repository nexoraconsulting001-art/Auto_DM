// R22 (Stryker gaps in src/modules/team/invites.js): taking up a team invitation. It joins only with the invitation's
// code AND a verified number or email it was sent to; an account already on the team keeps its role; a shopper's row
// or a removed account becomes the team account and loses every session it had; a business with no free seat answers
// conflict and changes nothing.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { subjectHash, tokenHash } from '../../../src/contracts/accounts.js';
import { acceptInvite } from '../../../src/modules/team/invites.js';
import { bindTenant } from '../../../src/repos/index.js';
import { withTenant } from '../../../src/tenancy.js';
import { setup } from '../../helpers.js';

const config = { sessionSecret: 'invite-secret-'.padEnd(40, 'x') };
let world;
let n = 0;
before(async () => {
  world = await setup();
});
after(() => world?.db.close());

const q = (sql, params) => world.db.platform.query(sql, params);
const mobile = () => `97${String(10_000_000 + ++n * 53).padStart(8, '0')}`;
const accept = (args) => acceptInvite({ db: world.db, config }, args);

async function business({ seats = 50 } = {}) {
  const tenant = await world.platform.tenants.ensure({ slug: `inv-${process.pid}-${++n}`, name: 'Invites' });
  await q(`INSERT INTO tenant_features (tenant_id, feature, enabled, limit_value) VALUES ($1, 'staff.seats', true, $2)`, [tenant.id, seats]);
  const [owner] = await q(`INSERT INTO users (tenant_id, name, phone, email, password_hash, role) VALUES ($1, 'Owner', $2, '', NULL, 'owner') RETURNING id`, [tenant.id, mobile()]);
  return { tenant, ownerId: owner.id };
}

async function invite({ tenant, ownerId }, { kind = 'phone', contact, role = 'staff', permissions = [], code = `code-${++n}`, expires = "now() + interval '7 days'" }) {
  const hash = subjectHash(config.sessionSecret, kind, contact);
  const [row] = await q(
    `INSERT INTO team_invites (tenant_id, contact_kind, contact_hash, role, permissions, token_hash, invited_by, expires_at) VALUES ($1, $2, $3, $4, $5, $6, $7, ${expires}) RETURNING id`,
    [tenant.id, kind, hash, role, permissions, tokenHash(code), ownerId],
  );
  return { id: row.id, code };
}

const person = async (name = '') => Number((await q('INSERT INTO people (name) VALUES ($1) RETURNING id', [name]))[0].id);
const inviteRow = async (id) => (await q('SELECT accepted_at, accepted_user_id FROM team_invites WHERE id = $1', [id]))[0];
const userRow = async (id) => (await q('SELECT name, phone, role, permissions, person_id, removed_at FROM users WHERE id = $1', [id]))[0];

async function sessionFor(tenant, userId) {
  const repos = bindTenant(world.platform, tenant);
  return withTenant(tenant, async () => {
    const token = await repos.sessions.create(userId, 30);
    return { alive: () => withTenant(tenant, () => repos.sessions.find(token)) };
  });
}

test('the code alone, or the number alone, joins nobody; nor does a used, revoked or expired invitation', async () => {
  const biz = await business();
  const phone = mobile();
  const inv = await invite(biz, { contact: `+91${phone}` });
  const me = await person();
  const mine = { personId: me, phones: [`+91${phone}`] };
  assert.equal(await accept({ ...mine, code: 'wrong' }), null);
  assert.equal(await accept({ personId: me, phones: [`+91${mobile()}`], code: inv.code }), null, 'a code for someone else\'s number');
  assert.equal(await accept({ personId: me, phones: [], emails: [], code: inv.code }), null, 'no verified contact at all');
  assert.equal(await accept({ ...mine, personId: null, code: inv.code }), null, 'nobody signed in');
  assert.equal(await accept({ ...mine, code: '' }), null);
  assert.equal(await accept({ ...mine, code: 12345 }), null);
  assert.equal((await inviteRow(inv.id)).accepted_at, null, 'nothing was taken');

  const revoked = await invite(await business(), { contact: `+91${phone}` });
  await q('UPDATE team_invites SET revoked_at = now() WHERE id = $1', [revoked.id]);
  assert.equal(await accept({ ...mine, code: revoked.code }), null);
  const expired = await invite(await business(), { contact: `+91${phone}`, expires: "now() - interval '1 minute'" });
  assert.equal(await accept({ ...mine, code: expired.code }), null);

  const joined = await accept({ ...mine, code: inv.code });
  assert.equal(joined.tenantId, biz.tenant.id);
  assert.equal(await accept({ ...mine, code: inv.code }), null, 'a used invitation');
});

test('a new team member: the invitation\'s role and permissions, their verified number, their name, and the record', async () => {
  const biz = await business();
  const phone = mobile();
  const inv = await invite(biz, { contact: `+91${phone}`, role: 'staff', permissions: ['orders', 'catalog'] });
  const me = await person();
  const joined = await accept({ personId: me, code: inv.code, name: 'R'.repeat(90), phones: [`+91${phone}`] });
  assert.deepEqual(joined, { tenantId: biz.tenant.id, userId: joined.userId });
  const u = await userRow(joined.userId);
  assert.deepEqual({ ...u, person_id: Number(u.person_id) }, { name: 'R'.repeat(80), phone, role: 'staff', permissions: ['orders', 'catalog'], person_id: me, removed_at: null });
  const row = await inviteRow(inv.id);
  assert.ok(row.accepted_at);
  assert.equal(row.accepted_user_id, joined.userId);
  const [audit] = await withTenant(biz.tenant, () => world.db.query(`SELECT actor, target, details FROM audit_log WHERE action = 'team.invite_accepted' AND target = $1`, [`invite:${inv.id}`]));
  assert.equal(audit.actor, `user:${joined.userId}`);
  const details = typeof audit.details === 'string' ? JSON.parse(audit.details) : audit.details;
  assert.deepEqual(details, { inviteId: inv.id, userId: joined.userId, role: 'staff', contactKind: 'phone' });
});

test('an email invitation matches the person\'s verified email whatever its case; a nameless member is "Team member"', async () => {
  const biz = await business();
  const inv = await invite(biz, { kind: 'email', contact: 'priya@example.in', role: 'manager' });
  const me = await person();
  const joined = await accept({ personId: me, code: inv.code, phones: [], emails: ['', 'Priya@Example.IN'] });
  assert.ok(joined);
  const u = await userRow(joined.userId);
  assert.equal(u.name, 'Team member');
  assert.equal(u.role, 'manager');
  assert.deepEqual(u.permissions, []);
  assert.equal(u.phone, `person:${me}`, 'no verified number: a placeholder no typed number equals');
});

test('someone already on the team keeps their role; the invitation is only marked taken', async () => {
  const biz = await business();
  const phone = mobile();
  const me = await person();
  const [mgr] = await q(`INSERT INTO users (tenant_id, name, phone, email, password_hash, role, person_id) VALUES ($1, 'Mina', $2, '', NULL, 'manager', $3) RETURNING id`, [biz.tenant.id, phone, me]);
  const s = await sessionFor(biz.tenant, mgr.id);
  const inv = await invite(biz, { contact: `+91${phone}`, role: 'staff', permissions: ['orders'] });
  const joined = await accept({ personId: me, code: inv.code, phones: [`+91${phone}`] });
  assert.equal(joined.userId, mgr.id);
  const u = await userRow(mgr.id);
  assert.equal(u.role, 'manager');
  assert.deepEqual(u.permissions, []);
  assert.ok(await s.alive(), 'their sessions go on');
  assert.equal((await inviteRow(inv.id)).accepted_user_id, mgr.id);
});

test('their own account is the one used even when a shopper\'s row there has their verified number', async () => {
  const biz = await business();
  const me = await person();
  const phone = mobile();
  const [mine] = await q(`INSERT INTO users (tenant_id, name, phone, email, password_hash, role, person_id) VALUES ($1, 'Mine', $2, '', NULL, 'staff', $3) RETURNING id`, [biz.tenant.id, `person:${me}`, me]);
  const [shopper] = await q(`INSERT INTO users (tenant_id, name, phone, email, password_hash, role) VALUES ($1, 'Shopper', $2, '', NULL, 'customer') RETURNING id`, [biz.tenant.id, phone]);
  const inv = await invite(biz, { contact: `+91${phone}`, role: 'manager' });
  const joined = await accept({ personId: me, code: inv.code, phones: [`+91${phone}`] });
  assert.equal(joined.userId, mine.id);
  assert.equal((await userRow(mine.id)).role, 'staff');
  assert.equal((await userRow(shopper.id)).role, 'customer', 'the shopper row is left alone');
});

test('a team account with their verified number that nobody had proved becomes theirs, role unchanged', async () => {
  const biz = await business();
  const me = await person();
  const phone = mobile();
  const [unproved] = await q(`INSERT INTO users (tenant_id, name, phone, email, password_hash, role, permissions) VALUES ($1, 'Unproved', $2, '', NULL, 'staff', '{orders}') RETURNING id`, [biz.tenant.id, phone]);
  const inv = await invite(biz, { contact: `+91${phone}`, role: 'manager' });
  const joined = await accept({ personId: me, code: inv.code, phones: [`+91${phone}`] });
  assert.equal(joined.userId, unproved.id);
  const u = await userRow(unproved.id);
  assert.deepEqual([Number(u.person_id), u.role, u.permissions], [me, 'staff', ['orders']]);
});

test('a shopper\'s row with the verified number becomes the team account, and its sessions end', async () => {
  const biz = await business();
  const phone = mobile();
  const [shopper] = await q(`INSERT INTO users (tenant_id, name, phone, email, password_hash, role) VALUES ($1, 'Shopper', $2, '', NULL, 'customer') RETURNING id`, [biz.tenant.id, phone]);
  const s = await sessionFor(biz.tenant, shopper.id);
  assert.ok(await s.alive());
  const inv = await invite(biz, { contact: `+91${phone}`, role: 'staff', permissions: ['inbox'] });
  const me = await person();
  const joined = await accept({ personId: me, code: inv.code, phones: [`+91${phone}`] });
  assert.equal(joined.userId, shopper.id);
  const u = await userRow(shopper.id);
  assert.deepEqual([u.role, u.permissions, Number(u.person_id)], ['staff', ['inbox'], me]);
  assert.equal(await s.alive(), null, 'a session opened as a shopper never becomes a team member\'s');
});

test('an account removed earlier comes back with the invitation\'s role, and none of its old sessions', async () => {
  const biz = await business();
  const phone = mobile();
  const me = await person();
  const [old] = await q(`INSERT INTO users (tenant_id, name, phone, email, password_hash, role, permissions, person_id) VALUES ($1, 'Old', $2, '', NULL, 'staff', '{orders}', $3) RETURNING id`, [biz.tenant.id, phone, me]);
  const s = await sessionFor(biz.tenant, old.id);
  await q('UPDATE users SET removed_at = now() WHERE id = $1', [old.id]);
  const inv = await invite(biz, { contact: `+91${phone}`, role: 'manager' });
  const joined = await accept({ personId: me, code: inv.code, phones: [`+91${phone}`] });
  assert.equal(joined.userId, old.id);
  const u = await userRow(old.id);
  assert.deepEqual([u.role, u.permissions, u.removed_at], ['manager', [], null]);
  assert.equal(await s.alive(), null);
});

test('a number held in the business by another person\'s account is not taken over: the new member gets a placeholder', async () => {
  const biz = await business();
  const phone = mobile();
  const someone = await person();
  const [theirs] = await q(`INSERT INTO users (tenant_id, name, phone, email, password_hash, role, person_id) VALUES ($1, 'Them', $2, '', NULL, 'customer', $3) RETURNING id`, [biz.tenant.id, phone, someone]);
  const inv = await invite(biz, { contact: `+91${phone}` });
  const me = await person('Kiran');
  const joined = await accept({ personId: me, code: inv.code, name: 'Kiran', phones: [`+91${phone}`] });
  assert.notEqual(joined.userId, theirs.id);
  const u = await userRow(joined.userId);
  assert.deepEqual([u.name, u.phone], ['Kiran', `person:${me}`]);
  assert.equal((await userRow(theirs.id)).role, 'customer', 'their row is untouched');
});

test('no free seat: the answer is conflict, nobody joins and the invitation stays open', async () => {
  const biz = await business({ seats: 1 });
  const phone = mobile();
  const inv = await invite(biz, { contact: `+91${phone}` });
  await q(`UPDATE tenant_features SET limit_value = 0 WHERE tenant_id = $1 AND feature = 'staff.seats'`, [biz.tenant.id]);
  const me = await person();
  await assert.rejects(() => accept({ personId: me, code: inv.code, phones: [`+91${phone}`] }), (err) => err.code === 'conflict' && /seat/.test(err.message));
  assert.equal((await inviteRow(inv.id)).accepted_at, null);
  assert.equal((await q('SELECT count(*)::int AS n FROM users WHERE tenant_id = $1', [biz.tenant.id]))[0].n, 1, 'only the owner');
});
