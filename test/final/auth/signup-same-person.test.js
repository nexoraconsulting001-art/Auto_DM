// SIGNUP-SAME-PERSON (2026-12-14): a person whose sign-up isn't finished lands on the sign-up screen on every console
// page load on the sign-in host, whatever the mode and whatever `next` said, and a sign-up already started is resumed
// there rather than started again. Before this only the exact address /admin/signup (the website's `next`) reached the
// sign-up screen: a sign-in that came back to /admin (no `next`, a retry after a Google error, the root, a later visit)
// left a new person on the dashboard with no sign-up run, and a started sign-up could not be resumed without its token.
// Also: the "tester added" notice of the Instagram beta reaches a Google-signed-up owner, whose users.email is blank by
// design (the address lives on their Google identity).
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { call, codeSignIn, random10, world } from '../../p7/signup-plans/support.js';
import { OWNER, otherBusiness, typedAccount } from '../../p5/accounts/support.js';
import { addBusiness, startWorld } from '../../p5/notifications/support.js';

const SIGNUP = '/admin/signup';

describe('console page loads for a person without a finished sign-up', () => {
  let w;
  before(async () => { w = await world(); });
  after(() => w?.close());

  const page = (pathname, cookie) => call(w, pathname, { headers: { cookie, accept: 'text/html' } });
  const signIn = (phone = random10()) => codeSignIn(w, { phone, transport: 'cookie' });
  const signup = (s, method, pathname, body) => call(w, `/api/v1${pathname}`, { method, body, headers: s.auth });
  const runsOf = async (personId) => Number((await w.sql('SELECT count(*)::int AS n FROM signup_runs WHERE person_id = $1 AND tenant_id IS NOT NULL', [personId]))[0].n);
  const personOf = async (phone) => Number((await w.sql('SELECT person_id FROM person_identities WHERE subject = $1', [`+91${phone}`]))[0].person_id);

  test('a brand-new person who comes back to /admin (no next) is sent to the sign-up screen, which records a run', async () => {
    await w.setMode('public');
    const phone = random10();
    const s = await signIn(phone);
    for (const where of ['/admin', '/admin/', '/admin/orders', '/admin/settings']) {
      const res = await page(where, s.cookie);
      assert.equal(res.status, 303, where);
      assert.equal(res.headers.get('location'), SIGNUP, where);
    }
    assert.notEqual((await page(SIGNUP, s.cookie)).status, 303, 'the sign-up screen itself opens');
    // The console's files and the API are never redirected.
    assert.notEqual((await page('/admin/assets/none.js', s.cookie)).headers.get('location'), SIGNUP);
    const status = await signup(s, 'GET', '/signup');
    assert.equal(status.status, 200);
    assert.ok(status.json.runToken, 'the sign-up screen opens a run');
    const personId = await personOf(phone);
    assert.equal(Number((await w.sql('SELECT count(*)::int AS n FROM signup_runs WHERE person_id = $1', [personId]))[0].n), 1);
  });

  test('whatever the mode: a non-held empty first business made while public still goes to sign-up after the mode changes', async () => {
    await w.setMode('public');
    const s = await signIn();
    await w.setMode('invite');
    const res = await page('/admin', s.cookie);
    assert.equal(res.status, 303);
    assert.equal(res.headers.get('location'), SIGNUP);
    await w.setMode('public');
  });

  test('a started but unfinished sign-up is resumed on the sign-up screen, never started again as a second business', async () => {
    await w.setMode('public');
    const phone = random10();
    const s = await signIn(phone);
    const personId = await personOf(phone);
    const first = await signup(s, 'GET', '/signup');
    const started = await signup(s, 'POST', '/signup', { accountType: 'creator', name: `Resume ${random10()}`, runToken: first.json.runToken });
    assert.equal(started.status, 201, JSON.stringify(started.json));

    // Later, a plain page load: the sign-up screen, not the dashboard; and /admin/signup with no ?run is not sent away.
    const later = await page('/admin', s.cookie);
    assert.equal(later.status, 303);
    assert.equal(later.headers.get('location'), SIGNUP);
    assert.notEqual((await page(SIGNUP, s.cookie)).status, 303);

    // The screen asks for status with no token: it gets the same run back, on its business, at the next step.
    const resumed = await signup(s, 'GET', '/signup');
    assert.equal(resumed.status, 200);
    assert.equal(resumed.json.tenantId, started.json.tenantId);
    assert.ok(resumed.json.steps.some((x) => x.step === 'account_type'));
    assert.equal(resumed.json.next, 'instagram_connected');
    // Starting again from that answer keeps the one business.
    const again = await signup(s, 'POST', '/signup', { accountType: 'creator', name: `Resume ${random10()}`, runToken: resumed.json.runToken });
    assert.equal(again.json.tenantId, started.json.tenantId);
    assert.equal(await runsOf(personId), 1, 'one run with a business');
    const owned = await w.sql(`SELECT count(*)::int AS n FROM users WHERE person_id = $1 AND role = 'owner' AND removed_at IS NULL`, [personId]);
    assert.equal(owned[0].n, 1, 'one business for the person');
  });

  test('a finished sign-up goes to the dashboard, and sign-up sends them there too', async () => {
    await w.setMode('public');
    const phone = random10();
    const s = await signIn(phone);
    const first = await signup(s, 'GET', '/signup');
    await signup(s, 'POST', '/signup', { accountType: 'creator', name: `Done ${random10()}`, runToken: first.json.runToken });
    await w.sql('UPDATE signup_runs SET finished_at = now() WHERE person_id = $1', [await personOf(phone)]);
    assert.notEqual((await page('/admin', s.cookie)).status, 303, 'the dashboard opens');
    const res = await page(SIGNUP, s.cookie);
    assert.equal(res.status, 303);
    assert.equal(res.headers.get('location'), '/admin');
  });

  test('an established seller (a real business, no sign-up run) keeps the dashboard', async () => {
    await w.setMode('public');
    const s = await signIn(OWNER.phone);
    assert.notEqual((await page('/admin', s.cookie)).status, 303);
    assert.notEqual((await page('/admin/orders', s.cookie)).status, 303);
  });

  test('the owner of an empty Free business we onboarded (no sign-up run, nothing in it yet) keeps the dashboard', async () => {
    // CI-6AAE145: adoptableBusiness took any empty Free business as the first sign-in's, so this owner went to sign-up.
    await w.setMode('public');
    const phone = random10();
    const tenant = await otherBusiness(w, `Onboarded ${random10()}`);
    await typedAccount(w, tenant, { name: 'Onboarded Owner', phone, role: 'owner' });
    const s = await codeSignIn(w, { phone, transport: 'cookie', tenantId: tenant.id });
    for (const where of ['/admin', '/admin/settings']) assert.notEqual((await page(where, s.cookie)).status, 303, where);
    const res = await page(SIGNUP, s.cookie);
    assert.equal(res.status, 303, 'the sign-up screen sends them to their console');
    assert.equal(res.headers.get('location'), '/admin');
  });

  test('a held person is still kept to the sign-up or waiting page, as before', async () => {
    await w.setMode('closed');
    const s = await signIn();
    const res = await page('/admin', s.cookie);
    assert.equal(res.status, 303);
    assert.equal(res.headers.get('location'), '/admin/waiting');
    await w.setMode('public');
  });
});

describe('the beta "tester added" notice for a Google-signed-up owner', () => {
  let n;
  before(async () => { n = await startWorld({ push: false, whatsapp: false }); });
  after(() => n?.close());

  test('goes to the email on their Google identity, since users.email is blank for them', async () => {
    const { tenant, owner } = await addBusiness(n, `beta-google-${Date.now() % 1e6}`);
    const [person] = await n.sql(`INSERT INTO people (name) VALUES ('Google Owner') RETURNING id`);
    await n.sql(`INSERT INTO person_identities (person_id, kind, subject, email, verified_at) VALUES ($1, 'google', $2, $3, now())`, [person.id, `g-beta-${person.id}`, 'google.owner@shop.example']);
    await n.sql(`UPDATE users SET person_id = $2, email = '' WHERE id = $1`, [owner, person.id]);
    await n.sims.email.post('/reset');
    await n.notify.emit({ event: 'beta.tester_added', tenantId: tenant.id, audience: 'owner', key: `beta:test-${person.id}`, data: { requestId: 1 }, link: '/connect', channels: ['email'] });
    await n.worker().drain();
    const calls = (await n.sims.email.get('/calls')).calls ?? [];
    const sent = calls.filter((c) => /messages/.test(c.path ?? '')).map((c) => JSON.stringify(c.body ?? c));
    assert.ok(sent.some((b) => b.includes('google.owner@shop.example')), 'the notice is addressed to the Google email');
  });
});
