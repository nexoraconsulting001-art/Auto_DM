// R22 (Stryker gaps in src/modules/accounts/people.js): a person per verified identity, the seller accounts that become
// theirs only by proof (a verified phone equal to the account's), a sign-in method moved between people only when the
// other person is nothing but that identity, and the first business of someone who has none.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { peopleService } from '../../../src/modules/accounts/people.js';
import { withTenant } from '../../../src/tenancy.js';
import { setup } from '../../helpers.js';

let world;
let people;
let n = 0;
before(async () => {
  world = await setup();
  people = peopleService({ db: world.db });
});
after(() => world?.db.close());

const q = (sql, params) => world.db.platform.query(sql, params);
const uniq = () => `${process.pid}-${++n}`;
/** A ten-digit Indian mobile number not used elsewhere in this file. */
const mobile = () => `98${String(70_000_000 + ++n * 37).padStart(8, '0')}`;
const business = (label) => world.platform.tenants.ensure({ slug: `p-${label}-${uniq()}`.toLowerCase(), name: label });
async function seller(tenant, { phone, role = 'owner', removed = false, personId = null }) {
  const [u] = await q(
    `INSERT INTO users (tenant_id, name, phone, email, password_hash, role, person_id, removed_at) VALUES ($1, 'Seller', $2, '', NULL, $3, $4, ${removed ? 'now()' : 'NULL'}) RETURNING id`,
    [tenant.id, phone, role, personId],
  );
  return Number(u.id);
}
const ownerOf = async (userId) => (await q('SELECT person_id, phone FROM users WHERE id = $1', [userId]))[0];

test('one verified identity is one person: made once, found after, and its email and missing name kept up to date', async () => {
  const subject = `g-${uniq()}`;
  const first = await people.findOrMake({ kind: 'google', subject, email: 'asha@example.in' });
  assert.equal(first.created, true);
  assert.deepEqual(await people.person(first.personId), { id: first.personId, name: '' });

  const again = await people.findOrMake({ kind: 'google', subject, email: 'asha.k@example.in', name: 'Asha Kulkarni' });
  assert.deepEqual(again, { personId: first.personId, created: false });
  const [g] = await people.identities(first.personId);
  assert.equal(g.email, 'asha.k@example.in', 'the provider\'s current verified email is kept');
  assert.equal((await people.person(first.personId)).name, 'Asha Kulkarni', 'a name is filled in when the person had none');

  await people.findOrMake({ kind: 'google', subject, email: 'asha.k@example.in', name: 'Someone Else' });
  assert.equal((await people.person(first.personId)).name, 'Asha Kulkarni', 'a name already there is not replaced');
  assert.deepEqual(await people.identityOwner('google', subject), { personId: first.personId, email: 'asha.k@example.in', name: 'Asha Kulkarni' });
  assert.equal(await people.identityOwner('google', `g-${uniq()}`), null);
});

test('a phone identity never carries an email, and a long name is cut to 80 characters', async () => {
  const phone = `+91${mobile()}`;
  const made = await people.findOrMake({ kind: 'phone', subject: phone, email: 'x@example.in', name: 'N'.repeat(100) });
  assert.equal(made.created, true);
  assert.equal((await people.person(made.personId)).name, 'N'.repeat(80));
  await people.findOrMake({ kind: 'phone', subject: phone, email: 'y@example.in' });
  const [i] = await people.identities(made.personId);
  assert.equal(i.email, '');
  assert.deepEqual(await people.phonesOf(made.personId), [phone]);
});

test('two sign-ins with the same new identity at once end as one person, with no stray person left', async () => {
  const subject = `a-${uniq()}`;
  const first = await people.findOrMake({ kind: 'apple', subject, name: `Race ${subject}` });
  // The second sign-in looked the identity up just before the first one's row committed: its read found nobody.
  const platform = world.db.platform;
  let missed = false;
  const late = peopleService({
    db: {
      platform: {
        ...platform,
        query: (sql, params) => {
          if (!missed && /FROM person_identities i JOIN people p/.test(sql)) { missed = true; return Promise.resolve([]); }
          return platform.query(sql, params);
        },
        tx: (fn) => platform.tx(fn),
      },
    },
  });
  const second = await late.findOrMake({ kind: 'apple', subject, name: `Race ${subject}` });
  assert.equal(missed, true);
  assert.deepEqual(second, { personId: first.personId, created: false }, 'the identity is the first sign-in\'s person');
  const rows = await q('SELECT count(*)::int AS n FROM people WHERE name = $1', [`Race ${subject}`]);
  assert.equal(rows[0].n, 1, 'the person made by the sign-in that lost is removed');
});

test('a verified phone ties exactly the live seller accounts with that number nobody has proved, never another person\'s', async () => {
  const digits = mobile();
  const { personId } = await people.findOrMake({ kind: 'phone', subject: `+91${digits}` });
  const [a, b, c, d, e] = await Promise.all(['Ta', 'Tb', 'Tc', 'Td', 'Te'].map(business));
  const mine = await seller(a, { phone: digits });
  const asE164 = await seller(b, { phone: `+91${digits}`, role: 'staff' });
  const removed = await seller(c, { phone: digits, removed: true });
  const shopper = await seller(d, { phone: digits, role: 'customer' });
  const { personId: someoneElse } = await people.findOrMake({ kind: 'phone', subject: `+91${mobile()}` });
  const theirs = await seller(e, { phone: digits, personId: someoneElse });
  const otherNumber = await seller(e, { phone: mobile(), role: 'staff' });

  await people.reconcile(personId);
  assert.equal(Number((await ownerOf(mine)).person_id), personId, 'the account with the ten digits');
  assert.equal(Number((await ownerOf(asE164)).person_id), personId, 'the account with the full number');
  assert.equal((await ownerOf(removed)).person_id, null, 'a removed account stays removed');
  assert.equal((await ownerOf(shopper)).person_id, null, 'a shopper record is no seller account');
  assert.equal(Number((await ownerOf(theirs)).person_id), someoneElse, 'an account another person proved stays theirs');
  assert.equal((await ownerOf(otherNumber)).person_id, null);
  const live = (await people.accounts(personId)).map((r) => r.tenant_id).sort();
  assert.deepEqual(live, [a.id, b.id].sort());
  assert.equal((await people.accountIn(personId, b.id))?.user_id, asE164);
  assert.equal(await people.accountIn(personId, c.id), null);

  const pairs = await q('SELECT count(*)::int AS n FROM memberships WHERE user_id = ANY($1)', [[mine, asE164]]);
  assert.equal(pairs[0].n, 2, 'the switcher links the two accounts both ways');
});

test('a person never gets a second account in a business where they already have one', async () => {
  const digits = mobile();
  const { personId } = await people.findOrMake({ kind: 'phone', subject: `+91${digits}` });
  const t = await business('Tone');
  const first = await seller(t, { phone: digits });
  await people.reconcile(personId);
  const second = await seller(t, { phone: `+91${digits}`, role: 'staff' });
  await people.reconcile(personId);
  assert.equal(Number((await ownerOf(first)).person_id), personId);
  assert.equal((await ownerOf(second)).person_id, null);
});

test('a business made before the person had a number gets the number once they verify one, unless someone there has it', async () => {
  const { personId } = await people.findOrMake({ kind: 'google', subject: `g-${uniq()}`, email: 'r@example.in', name: 'Ravi Shankar' });
  const made = await people.makeFirstBusiness(personId);
  assert.equal((await ownerOf(made.user_id)).phone, `person:${personId}`);

  const digits = mobile();
  await people.attach(personId, { kind: 'phone', subject: `+91${digits}` });
  await people.reconcile(personId);
  assert.equal((await ownerOf(made.user_id)).phone, digits);

  const { personId: p2 } = await people.findOrMake({ kind: 'google', subject: `g-${uniq()}`, email: 's@example.in' });
  const made2 = await people.makeFirstBusiness(p2);
  const taken = mobile();
  await seller({ id: made2.tenant_id }, { phone: taken, role: 'staff', personId: null, removed: true });
  await people.attach(p2, { kind: 'phone', subject: `+91${taken}` });
  await people.reconcile(p2);
  assert.equal((await ownerOf(made2.user_id)).phone, `person:${p2}`, 'a number someone else in the business has is not copied');
});

test('the first business: a free creator page named for the person, them as its owner, and its creation recorded', async () => {
  const digits = mobile();
  const { personId } = await people.findOrMake({ kind: 'phone', subject: `+91${digits}`, name: 'Meera  Iyer' });
  const made = await people.makeFirstBusiness(personId);
  assert.equal(made.role, 'owner');
  const [tenant] = await q('SELECT name, plan, account_type, signup_held, signup_opened_at, slug FROM tenants WHERE id = $1', [made.tenant_id]);
  assert.equal(tenant.name, 'Meera\'s page');
  assert.deepEqual([tenant.plan, tenant.account_type, tenant.signup_held], ['free', 'creator', false]);
  assert.ok(tenant.signup_opened_at, 'a working business is stamped as opened');
  assert.match(tenant.slug, /^c-[0-9a-f]{10}$/);
  const [user] = await q('SELECT name, phone, role, person_id, password_hash FROM users WHERE id = $1', [made.user_id]);
  assert.deepEqual({ ...user, person_id: Number(user.person_id) }, { name: 'Meera  Iyer', phone: digits, role: 'owner', person_id: personId, password_hash: null });
  const audit = await withTenant(made.tenant_id, () => world.db.query(`SELECT actor, action, target, details FROM audit_log WHERE action = 'business.created'`));
  assert.equal(audit.length, 1);
  assert.equal(audit[0].actor, `user:${made.user_id}`);
  assert.equal(audit[0].target, `tenant:${made.tenant_id}`);
  const details = typeof audit[0].details === 'string' ? JSON.parse(audit[0].details) : audit[0].details;
  assert.deepEqual(details, { accountType: 'creator', plan: 'free' });

  const { personId: nameless } = await people.findOrMake({ kind: 'apple', subject: `a-${uniq()}` });
  const plain = await people.makeFirstBusiness(nameless);
  const [t2] = await q('SELECT name FROM tenants WHERE id = $1', [plain.tenant_id]);
  const [u2] = await q('SELECT name, phone FROM users WHERE id = $1', [plain.user_id]);
  assert.equal(t2.name, 'My creator page');
  assert.deepEqual(u2, { name: 'Owner', phone: `person:${nameless}` });
});

test('a held first business is no working business yet, and the hold may be decided inside the transaction', async () => {
  const { personId } = await people.findOrMake({ kind: 'apple', subject: `a-${uniq()}` });
  const held = await people.makeFirstBusiness(personId, { held: true });
  const [t1] = await q('SELECT signup_held, signup_opened_at FROM tenants WHERE id = $1', [held.tenant_id]);
  assert.deepEqual(t1, { signup_held: true, signup_opened_at: null });
  const [a1] = await withTenant(held.tenant_id, () => world.db.query(`SELECT details FROM audit_log WHERE action = 'business.created'`));
  const d1 = typeof a1.details === 'string' ? JSON.parse(a1.details) : a1.details;
  assert.equal(d1.held, true);

  let askedInside = false;
  const decided = await people.makeFirstBusiness(personId, { held: async (t) => { askedInside = typeof t?.query === 'function'; return 1; } });
  assert.equal(askedInside, true);
  const [t2] = await q('SELECT signup_held FROM tenants WHERE id = $1', [decided.tenant_id]);
  assert.equal(t2.signup_held, true);

  await assert.rejects(() => people.makeFirstBusiness(personId, { held: async () => { throw new Error('cap check failed'); } }), /cap check failed/);
});

test('an address already taken is drawn again; three taken in a row is an error, not a shared business', async (t) => {
  const { personId } = await people.findOrMake({ kind: 'apple', subject: `a-${uniq()}` });
  const taken = Buffer.from('a1a2a3a4a5', 'hex');
  await q(`INSERT INTO tenants (slug, name) VALUES ('c-a1a2a3a4a5', 'Taken') ON CONFLICT DO NOTHING`);
  const real = crypto.randomBytes.bind(crypto);
  let draws = 0;
  t.mock.method(crypto, 'randomBytes', (size, ...rest) => (size === 5 && ++draws === 1 ? Buffer.from(taken) : real(size, ...rest)));
  const made = await people.makeFirstBusiness(personId);
  const [row] = await q('SELECT slug FROM tenants WHERE id = $1', [made.tenant_id]);
  assert.notEqual(row.slug, 'c-a1a2a3a4a5');
  assert.equal((await q(`SELECT count(*)::int AS n FROM users WHERE tenant_id = (SELECT id FROM tenants WHERE slug = 'c-a1a2a3a4a5')`))[0].n, 0, 'nobody was added to the business that had the address');

  t.mock.method(crypto, 'randomBytes', (size, ...rest) => (size === 5 ? Buffer.from(taken) : real(size, ...rest)));
  await assert.rejects(() => people.makeFirstBusiness(personId), /Could not choose an address/);
});

test('attaching a sign-in: new is added, the same person\'s is nothing new, another real person\'s is refused', async () => {
  const { personId } = await people.findOrMake({ kind: 'apple', subject: `a-${uniq()}` });
  const google = `g-${uniq()}`;
  await people.attach(personId, { kind: 'google', subject: google, email: 'me@example.in' });
  await people.attach(personId, { kind: 'google', subject: google, email: 'me@example.in' });
  assert.deepEqual((await people.identities(personId)).filter((i) => i.kind === 'google').map((i) => [i.subject, i.email]), [[google, 'me@example.in']]);
  const phone = `+91${mobile()}`;
  await people.attach(personId, { kind: 'phone', subject: phone, email: 'ignored@example.in' });
  assert.equal((await people.identities(personId)).find((i) => i.kind === 'phone').email, '', 'a phone carries no email');

  // Another person with an account: their sign-in is theirs.
  const theirPhone = mobile();
  const { personId: other } = await people.findOrMake({ kind: 'phone', subject: `+91${theirPhone}` });
  const t1 = await business('Tother');
  await seller(t1, { phone: theirPhone, personId: other });
  await assert.rejects(() => people.attach(personId, { kind: 'phone', subject: `+91${theirPhone}` }), (err) => err.code === 'conflict');
  assert.equal((await people.identityOwner('phone', `+91${theirPhone}`)).personId, other);

  // Another person with no account but a second sign-in is a real person too.
  const subj = `g-${uniq()}`;
  const { personId: twoWays } = await people.findOrMake({ kind: 'google', subject: subj, email: 'two@example.in' });
  await people.attach(twoWays, { kind: 'apple', subject: `a-${uniq()}` });
  await assert.rejects(() => people.attach(personId, { kind: 'google', subject: subj }), (err) => err.code === 'conflict');
  assert.equal((await people.identityOwner('google', subj)).personId, twoWays);
});

test('a sign-in whose person is only that sign-in (made by a browser sign-in started to link it) moves, and that person goes', async () => {
  const { personId } = await people.findOrMake({ kind: 'apple', subject: `a-${uniq()}` });
  const subj = `g-${uniq()}`;
  const { personId: bare } = await people.findOrMake({ kind: 'google', subject: subj, email: 'old@example.in' });
  await people.attach(personId, { kind: 'google', subject: subj, email: 'new@example.in' });
  assert.deepEqual(await people.identityOwner('google', subj), { personId, email: 'new@example.in', name: '' });
  assert.equal(await people.person(bare), null);

  const phone = `+91${mobile()}`;
  const { personId: barePhone } = await people.findOrMake({ kind: 'phone', subject: phone });
  await people.attach(personId, { kind: 'phone', subject: phone, email: 'x@example.in' });
  const moved = (await people.identities(personId)).find((i) => i.subject === phone);
  assert.equal(moved.email, '', 'a moved phone carries no email');
  assert.equal(await people.person(barePhone), null);
});
