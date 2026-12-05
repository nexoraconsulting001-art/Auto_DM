// R22 (Stryker gaps in src/modules/team/index.js): the team module's own rules, called as the router calls them inside
// the business. Which contact an invitation may be for, what the list shows of each member and invitation (and nothing
// about an invited person), paging, the last owner kept, permissions only for staff, and the audit rows.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { team, acceptInvite } from '../../../src/modules/team/index.js';
import { bindTenant } from '../../../src/repos/index.js';
import { withTenant } from '../../../src/tenancy.js';
import { setup } from '../../helpers.js';

const config = { sessionSecret: 'team-secret-'.padEnd(40, 'y') };
let world;
let api;
let n = 0;
before(async () => {
  world = await setup();
  api = team.api({ db: world.db, config });
});
after(() => world?.db.close());

const q = (sql, params) => world.db.platform.query(sql, params);
const mobile = () => `96${String(20_000_000 + ++n * 71).padStart(8, '0')}`;
const cursorOf = (key) => Buffer.from(JSON.stringify(key)).toString('base64url');

async function business() {
  const tenant = await world.platform.tenants.ensure({ slug: `team-${process.pid}-${++n}`, name: 'Team' });
  await q(`INSERT INTO tenant_features (tenant_id, feature, enabled, limit_value) VALUES ($1, 'staff.seats', true, 50)`, [tenant.id]);
  const owner = await addUser(tenant, { name: 'Owner', role: 'owner' });
  return { tenant, owner: { id: owner } };
}
async function addUser(tenant, { name = 'Member', role = 'staff', permissions = [], personId = null, phone = mobile() } = {}) {
  const [u] = await q(
    `INSERT INTO users (tenant_id, name, phone, email, password_hash, role, permissions, person_id) VALUES ($1, $2, $3, '', NULL, $4, $5, $6) RETURNING id`,
    [tenant.id, name, phone, role, permissions, personId],
  );
  return u.id;
}
const call = (biz, route, args) => withTenant(biz.tenant, () => api[route]({ user: biz.owner, ...args }));
const audits = (biz, action) => withTenant(biz.tenant, () => world.db.query('SELECT actor, target, details FROM audit_log WHERE action = $1 ORDER BY id', [action]))
  .then((rows) => rows.map((r) => ({ ...r, details: typeof r.details === 'string' ? JSON.parse(r.details) : r.details })));
const invalid = (err) => err.code === 'validation_failed' && Boolean(err.fields?.contact);
const conflict = (err) => err.code === 'conflict' && /owner/.test(err.message);

test('an invitation is for a phone number or a whole email address, nothing else', async () => {
  const biz = await business();
  for (const contact of ['not a contact', '@priya@example.in', 'priya@example.in@', 'priya@example', '', undefined]) {
    await assert.rejects(() => call(biz, 'team.invite', { body: { contact, role: 'staff', permissions: [] } }), invalid, String(contact));
  }
  const byPhone = await call(biz, 'team.invite', { body: { contact: ` ${mobile()} `, role: 'staff', permissions: ['orders', 'orders', 'inbox'] } });
  assert.equal(byPhone.contact, 'Phone number', 'the list never shows the number');
  assert.deepEqual(byPhone.permissions, ['orders', 'inbox'], 'each permission once');
  const byEmail = await call(biz, 'team.invite', { body: { contact: '  Priya.K@Example.IN ', role: 'manager', permissions: ['orders'] } });
  assert.equal(byEmail.contact, 'Email address');
  assert.deepEqual(byEmail.permissions, [], 'only staff carry permissions');
  const none = await call(biz, 'team.invite', { body: { contact: `+91${mobile()}`, role: 'staff' } });
  assert.deepEqual(none.permissions, []);

  // The email is stored in lower case, so the person's verified email in any case takes it up.
  const [person] = await q(`INSERT INTO people (name) VALUES ('Priya') RETURNING id`);
  const joined = await acceptInvite({ db: world.db, config }, { personId: Number(person.id), code: byEmail.code, emails: ['priya.k@example.in'] });
  assert.equal(joined?.tenantId, biz.tenant.id);
});

test('a new invitation to the same contact replaces the open one, lasts seven days, and is recorded without the contact', async () => {
  const biz = await business();
  const phone = mobile();
  const first = await call(biz, 'team.invite', { body: { contact: phone, role: 'staff', permissions: ['orders'] } });
  const second = await call(biz, 'team.invite', { body: { contact: `+91${phone}`, role: 'manager' } });
  const rows = await q('SELECT id, revoked_at, role FROM team_invites WHERE tenant_id = $1 ORDER BY id', [biz.tenant.id]);
  assert.deepEqual(rows.map((r) => [r.id, r.revoked_at === null, r.role]), [[first.id, false, 'staff'], [second.id, true, 'manager']]);
  const days = (new Date(second.expiresAt) - new Date(second.createdAt)) / 86_400_000;
  assert.ok(Math.abs(days - 7) < 0.01, `expires in ${days} days`);
  assert.ok(second.code && second.code !== first.code);
  const [, latest] = await audits(biz, 'team.invite');
  assert.deepEqual(latest, { actor: `user:${biz.owner.id}`, target: `invite:${second.id}`, details: { inviteId: second.id, contactKind: 'phone', role: 'manager', permissions: [] } });
  assert.doesNotMatch(JSON.stringify(await audits(biz, 'team.invite')), new RegExp(phone));
});

test('the list: each member with a masked number, permissions only for staff, who is you, who is verified; open invitations only', async () => {
  const biz = await business();
  const [p] = await q(`INSERT INTO people (name) VALUES ('V') RETURNING id`);
  const staff = await addUser(biz.tenant, { name: 'Staff', role: 'staff', permissions: ['orders'], personId: Number(p.id), phone: '9876543210' });
  const mgr = await addUser(biz.tenant, { name: 'Mgr', role: 'manager', permissions: ['orders'] });
  await addUser(biz.tenant, { name: 'Shopper', role: 'customer' });
  const removed = await addUser(biz.tenant, { name: 'Gone' });
  await q('UPDATE users SET removed_at = now() WHERE id = $1', [removed]);
  const open = await call(biz, 'team.invite', { body: { contact: mobile(), role: 'staff', permissions: ['inbox'] } });
  const revoked = await call(biz, 'team.invite', { body: { contact: 'r@example.in', role: 'staff' } });
  await q('UPDATE team_invites SET revoked_at = now() WHERE id = $1', [revoked.id]);

  const list = await call(biz, 'team.list', { query: { limit: 10 } });
  assert.deepEqual(list.items.map((m) => [m.id, m.name, m.role, m.permissions, m.you, m.verified]), [
    [biz.owner.id, 'Owner', 'owner', [], true, false],
    [staff, 'Staff', 'staff', ['orders'], false, true],
    [mgr, 'Mgr', 'manager', [], false, false],
  ]);
  assert.equal(list.items[1].phone, '+91 ••••• •3210');
  assert.equal(list.nextCursor, null);
  assert.deepEqual(list.invites.map((i) => [i.id, i.contact, i.role, i.permissions]), [[open.id, 'Phone number', 'staff', ['inbox']]]);
});

test('the list pages by id: exactly `limit` members a page, and a cursor that is no row id is refused', async () => {
  const biz = await business();
  const ids = [biz.owner.id];
  for (let i = 0; i < 3; i++) ids.push(await addUser(biz.tenant, { name: `S${i}` }));
  const first = await call(biz, 'team.list', { query: { limit: 2 } });
  assert.deepEqual(first.items.map((m) => m.id), ids.slice(0, 2));
  assert.ok(first.nextCursor);
  const second = await call(biz, 'team.list', { query: { limit: 2, cursor: first.nextCursor } });
  assert.deepEqual(second.items.map((m) => m.id), ids.slice(2));
  assert.equal(second.nextCursor, null);
  const exact = await call(biz, 'team.list', { query: { limit: 4 } });
  assert.equal(exact.items.length, 4);
  assert.equal(exact.nextCursor, null, 'no next page when the page holds them all');
  for (const cursor of [cursorOf(['x']), cursorOf([1, 2]), cursorOf([-1])]) {
    await assert.rejects(() => call(biz, 'team.list', { query: { limit: 2, cursor } }), (err) => Boolean(err.code), cursor);
  }
});

test('the last owner can be neither demoted nor removed; with a second owner both work', async () => {
  const biz = await business();
  await assert.rejects(() => call(biz, 'team.update', { params: { id: biz.owner.id }, body: { role: 'manager' } }), conflict);
  await assert.rejects(() => call(biz, 'team.remove', { params: { id: biz.owner.id } }), conflict);
  const same = await call(biz, 'team.update', { params: { id: biz.owner.id }, body: { role: 'owner' } });
  assert.equal(same.role, 'owner', 'staying owner is no demotion');
  const second = await addUser(biz.tenant, { name: 'Co-owner', role: 'owner' });
  const demoted = await call(biz, 'team.update', { params: { id: second }, body: { role: 'manager' } });
  assert.equal(demoted.role, 'manager');
  await call(biz, 'team.update', { params: { id: second }, body: { role: 'owner' } });
  await call(biz, 'team.remove', { params: { id: second } });
  assert.ok((await q('SELECT removed_at FROM users WHERE id = $1', [second]))[0].removed_at);
  await assert.rejects(() => call(biz, 'team.update', { params: { id: second }, body: { role: 'staff' } }), (err) => err.code === 'not_found', 'a removed account is no member');
});

test('permissions count only for staff: kept when only the role is sent, cleared for any other role, and audited from and to', async () => {
  const biz = await business();
  const s = await addUser(biz.tenant, { name: 'S', role: 'staff', permissions: ['orders'] });
  const kept = await call(biz, 'team.update', { params: { id: s }, body: {} });
  assert.deepEqual([kept.role, kept.permissions], ['staff', ['orders']], 'nothing sent: nothing changes');
  const changed = await call(biz, 'team.update', { params: { id: s }, body: { permissions: ['inbox', 'inbox', 'catalog'] } });
  assert.deepEqual(changed.permissions, ['inbox', 'catalog']);
  const mgr = await call(biz, 'team.update', { params: { id: s }, body: { role: 'manager', permissions: ['orders'] } });
  assert.deepEqual([mgr.role, mgr.permissions], ['manager', []]);
  const back = await call(biz, 'team.update', { params: { id: s }, body: { role: 'staff' } });
  assert.deepEqual(back.permissions, [], 'a manager made staff starts with none');
  const [, , third] = await audits(biz, 'team.update');
  assert.deepEqual(third, { actor: `user:${biz.owner.id}`, target: `user:${s}`, details: { userId: s, from: { role: 'staff', permissions: ['inbox', 'catalog'] }, to: { role: 'manager', permissions: [] } } });
  const [, , , fourth] = await audits(biz, 'team.update');
  assert.deepEqual(fourth.details.from, { role: 'manager', permissions: [] });

  // A manager whose row still carries permissions from long ago: they count for nothing, and a move to staff starts with none.
  const stale = await addUser(biz.tenant, { name: 'M', role: 'manager', permissions: ['orders', 'customers'] });
  const made = await call(biz, 'team.update', { params: { id: stale }, body: { role: 'staff' } });
  assert.deepEqual([made.role, made.permissions], ['staff', []]);
  const last = (await audits(biz, 'team.update')).at(-1);
  assert.deepEqual(last.details, { userId: stale, from: { role: 'manager', permissions: [] }, to: { role: 'staff', permissions: [] } });
});

test('removing a member ends their sessions and switcher pairs here and records it', async () => {
  const biz = await business();
  const other = await business();
  const [p] = await q(`INSERT INTO people (name) VALUES ('Two jobs') RETURNING id`);
  const here = await addUser(biz.tenant, { name: 'Here', personId: Number(p.id) });
  const there = await addUser(other.tenant, { name: 'There', personId: Number(p.id) });
  await q('INSERT INTO memberships (tenant_id, user_id, member_tenant_id, member_user_id) VALUES ($1, $2, $3, $4), ($3, $4, $1, $2)', [biz.tenant.id, here, other.tenant.id, there]);
  await withTenant(biz.tenant, () => bindTenant(world.platform, biz.tenant).sessions.create(here, 30));
  await withTenant(other.tenant, () => bindTenant(world.platform, other.tenant).sessions.create(there, 30));
  await call(biz, 'team.remove', { params: { id: here } });
  assert.equal((await q('SELECT count(*)::int AS n FROM memberships WHERE user_id = $1 OR member_user_id = $1', [here]))[0].n, 0);
  assert.equal((await q('SELECT count(*)::int AS n FROM sessions WHERE tenant_id = $1 AND user_id = $2 AND revoked_at IS NULL', [biz.tenant.id, here]))[0].n, 0);
  assert.equal((await q('SELECT removed_at FROM users WHERE id = $1', [there]))[0].removed_at, null, 'their account elsewhere stays');
  assert.equal((await q('SELECT count(*)::int AS n FROM sessions WHERE tenant_id = $1 AND user_id = $2 AND revoked_at IS NULL', [other.tenant.id, there]))[0].n, 1, 'and so does their session there');
  const [audit] = await audits(biz, 'team.remove');
  assert.deepEqual(audit, { actor: `user:${biz.owner.id}`, target: `user:${here}`, details: { userId: here, role: 'staff', families: 0 } });
});

test('seats in use: every seller account past the first owner and every open invitation', async () => {
  const biz = await business();
  const seats = () => withTenant(biz.tenant, () => team.counters({ db: world.db })['team.seats']());
  assert.equal(await seats(), 0);
  await addUser(biz.tenant, { role: 'manager' });
  await addUser(biz.tenant, { role: 'customer' });
  assert.equal(await seats(), 1);
  await call(biz, 'team.invite', { body: { contact: mobile(), role: 'owner' } });
  assert.equal(await seats(), 2);
});
