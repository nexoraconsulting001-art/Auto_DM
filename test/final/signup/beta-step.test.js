// BETA-STEP (2026-12-14): while Meta's App Review is pending, Connect Instagram first asks to join the beta. The platform
// setting (signup_settings.instagram_beta) is on by default; the business sends its Instagram username, an optional phone
// and a separate marketing consent that is never ticked for it; Bhava's team lists the requests in the Platform Console,
// exports them as a CSV whose cells cannot run as formulas, and marks each tester added (the owner is emailed through the
// notifications service only when Bhava's email is set up). Turning the setting off changes nothing else.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { platformRoutes, routes } from '../../../src/contracts/api/index.js';
import { world } from '../../p7/signup-plans/support.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (file) => fs.readFileSync(path.join(repoRoot, file), 'utf8');

let w;
before(async () => {
  w = await world({ overrides: { igAppId: '100200300' } }); // enough to build Meta's login address; nothing is fetched
  await w.setMode('public');
});
after(() => w?.close());

/** A new person with a working Free business of their own (a first sign-in while sign-up is public), named and with an email. */
async function owner({ name = 'Asha Rao', email = '' } = {}) {
  await w.sql('DELETE FROM rate_limit_hits');
  const who = await w.person();
  await w.sql('UPDATE people SET name = $2 WHERE id = $1', [who.personId, name]);
  if (email) await w.sql(`INSERT INTO person_identities (person_id, kind, subject, email, verified_at) VALUES ($1, 'google', $2, $3, now())`, [who.personId, `g-${who.personId}`, email]);
  const [{ tenant_id: tenantId }] = await w.sql(`SELECT tenant_id FROM users WHERE person_id = $1 AND role = 'owner' ORDER BY tenant_id LIMIT 1`, [who.personId]);
  return { ...who, tenantId: Number(tenantId) };
}

const beta = (who) => w.signup(who, 'GET', '/instagram/beta');
const join = (who, body) => w.signup(who, 'POST', '/instagram/beta', body);

test('the beta setting is on by default, and a business with no Instagram is shown the beta step', async () => {
  const [column] = await w.sql(`SELECT column_default FROM information_schema.columns WHERE table_name = 'signup_settings' AND column_name = 'instagram_beta'`);
  assert.equal(column.column_default, 'true');
  assert.equal((await w.sql('SELECT instagram_beta FROM signup_settings'))[0].instagram_beta, true);
  const settings = await w.console('GET', '/signup');
  assert.equal(settings.json.instagramBeta, true);

  const asha = await owner();
  const shown = await beta(asha);
  assert.equal(shown.status, 200, JSON.stringify(shown.json));
  assert.deepEqual(shown.json, { on: true, request: null });
  assert.deepEqual(routes['instagramBeta.join'].access.roles, ['owner', 'manager'], 'only those who may connect Instagram may join');
  assert.equal((await w.signup(null, 'GET', '/instagram/beta')).status, 401);
});

test('joining records the request; the marketing consent is unticked unless chosen, and is kept apart with its own time', async () => {
  const ravi = await owner({ name: 'Ravi K' });
  for (const [body, field] of [[{ igUsername: '' }, 'igUsername'], [{ igUsername: 'has space' }, 'igUsername'], [{ igUsername: 'ok_name', phone: '12' }, 'phone']]) {
    const refused = await join(ravi, body);
    assert.equal(refused.status, 400, JSON.stringify(body));
    assert.ok(refused.json.fields?.[field], `${field}: ${JSON.stringify(refused.json)}`);
  }
  assert.equal((await w.sql('SELECT count(*)::int AS n FROM instagram_beta_requests WHERE tenant_id = $1', [ravi.tenantId]))[0].n, 0, 'nothing is kept from a refused form');

  // No consent sent: it is false, never assumed.
  const joined = await join(ravi, { igUsername: '@Ravi.Looks', phone: '98765 43210' });
  assert.equal(joined.status, 200, JSON.stringify(joined.json));
  assert.deepEqual([joined.json.on, joined.json.request.igUsername, joined.json.request.phone, joined.json.request.marketingConsent, joined.json.request.status], [true, 'ravi.looks', '+919876543210', false, 'requested']);
  let [row] = await w.sql('SELECT * FROM instagram_beta_requests WHERE tenant_id = $1', [ravi.tenantId]);
  assert.deepEqual([row.person_id, row.marketing_consent, row.marketing_consent_at, row.status], [ravi.personId, false, null, 'requested']);
  assert.equal((await w.sql(`SELECT count(*)::int AS n FROM audit_log WHERE tenant_id = $1 AND action = 'instagram.beta_requested'`, [ravi.tenantId]))[0].n, 1);

  // Ticked later: consent is stored with its time, the request stays one row; unticked again clears it.
  await join(ravi, { igUsername: 'ravi.looks', marketingConsent: true });
  [row] = await w.sql('SELECT * FROM instagram_beta_requests WHERE tenant_id = $1', [ravi.tenantId]);
  assert.deepEqual([row.marketing_consent, row.marketing_consent_at instanceof Date, row.phone], [true, true, '']);
  await join(ravi, { igUsername: 'ravi.looks', marketingConsent: false });
  [row] = await w.sql('SELECT * FROM instagram_beta_requests WHERE tenant_id = $1', [ravi.tenantId]);
  assert.deepEqual([row.marketing_consent, row.marketing_consent_at], [false, null]);
  assert.equal((await w.sql('SELECT count(*)::int AS n FROM instagram_beta_requests WHERE tenant_id = $1', [ravi.tenantId]))[0].n, 1);
  assert.deepEqual((await beta(ravi)).json.request.marketingConsent, false);

  // The pages show the checkbox unticked, apart from the submit button's words, on both consoles and the app.
  for (const file of ['console/src/features/connect/BetaStep.jsx', 'apps/owner/src/features/connect/BetaCard.js']) {
    const source = read(file);
    assert.match(source, /marketingConsent: false/, `${file}: unticked by default`);
    assert.match(source, /BETA_COPY\.consent|connect\.beta\.consent/, file);
  }
});

test('the Platform Console lists the requests with name, email, username, phone, consent, date and status, and exports a formula-safe CSV', async () => {
  const meera = await owner({ name: '=HYPERLINK("http://evil.example","x")', email: 'meera@shop.example' });
  await w.sql('UPDATE tenants SET name = $2 WHERE id = $1', [meera.tenantId, '+SUM(1,2)']);
  await join(meera, { igUsername: 'meera.home', phone: '+447911123456', marketingConsent: true });

  const list = await w.console('GET', '/signup/beta-requests');
  assert.equal(list.status, 200, JSON.stringify(list.json));
  const mine = list.json.items.find((r) => r.tenantId === meera.tenantId);
  assert.deepEqual(
    [mine.name, mine.email, mine.business, mine.igUsername, mine.phone, mine.marketingConsent, mine.status, typeof mine.createdAt],
    ['=HYPERLINK("http://evil.example","x")', 'meera@shop.example', '+SUM(1,2)', 'meera.home', '+447911123456', true, 'requested', 'string'],
  );
  assert.ok(list.json.items.every((r, i, all) => i === 0 || all[i - 1].id > r.id), 'newest first');
  const requested = await w.console('GET', '/signup/beta-requests?status=requested');
  assert.ok(requested.json.items.every((r) => r.status === 'requested'));
  assert.equal((await w.console('GET', '/signup/beta-requests?status=nope')).status, 400);

  const file = await w.console('GET', '/signup/beta-requests/file');
  assert.equal(file.status, 200, JSON.stringify(file.json));
  assert.match(file.json.fileName, /^beta-requests-\d{4}-\d{2}-\d{2}\.csv$/);
  const lines = file.json.csv.replace(/^﻿/, '').trim().split(/\r\n/);
  assert.equal(lines[0], 'Name,Email,Business,Instagram username,Phone or WhatsApp,Early access and offers,Requested,Status');
  const line = lines.find((l) => l.includes('meera.home'));
  assert.ok(line.startsWith(`"'=HYPERLINK(""http://evil.example"",""x"")"`), line);
  assert.match(line, /,'\+SUM\(1\,2\)|,"'\+SUM\(1,2\)"/, 'the business name cannot run as a formula');
  assert.match(line, /,'\+447911123456,/, 'a phone starting with + is written as text');
  assert.match(line, /,Yes,/);
  for (const cell of line.match(/(?:^|,)("(?:[^"]|"")*"|[^,]*)/g).map((c) => c.replace(/^,/, '').replace(/^"|"$/g, ''))) {
    assert.doesNotMatch(cell, /^[=+\-@]/, `no cell starts a formula: ${cell}`);
  }
  assert.equal((await w.sql(`SELECT count(*)::int AS n FROM audit_log WHERE tenant_id IS NULL AND action = 'signup.beta_exported'`))[0].n, 1, 'the export is on record');
});

test('Mark tester added records it with a reason; the owner is emailed only when Bhava’s email is set up, and Connect shows as connected', async () => {
  const notify = w.ctx.notify;
  const channels = notify.channels;
  // Without email: the mark is only recorded.
  const kiran = await owner({ name: 'Kiran' });
  await join(kiran, { igUsername: 'kiran.studio' });
  const [{ id: kiranId }] = await w.sql('SELECT id FROM instagram_beta_requests WHERE tenant_id = $1', [kiran.tenantId]);
  assert.equal((await w.console('POST', `/signup/beta-requests/${kiranId}/tester-added`, {})).status, 400, 'a reason is needed');
  const marked = await w.console('POST', `/signup/beta-requests/${kiranId}/tester-added`, { reason: 'Added in Meta app roles' });
  assert.equal(marked.status, 200, JSON.stringify(marked.json));
  assert.deepEqual([marked.json.status, marked.json.notified, typeof marked.json.testerAddedAt], ['tester_added', 'not_configured', 'string']);
  assert.equal((await w.sql(`SELECT count(*)::int AS n FROM notification_events WHERE tenant_id = $1 AND kind = 'beta.tester_added'`, [kiran.tenantId]))[0].n, 0);
  assert.equal((await w.sql(`SELECT count(*)::int AS n FROM audit_log WHERE tenant_id = $1 AND action = 'signup.beta_tester_added'`, [kiran.tenantId]))[0].n, 1);
  assert.equal((await beta(kiran)).json.request.status, 'tester_added', 'the business sees it too');
  assert.equal((await w.console('POST', '/signup/beta-requests/999999/tester-added', { reason: 'x' })).status, 404);

  // With email: the notification is handed to the notifications service, once.
  notify.channels = () => ({ ...channels(), email: true });
  try {
    const lata = await owner({ name: 'Lata' });
    await join(lata, { igUsername: 'lata.crafts' });
    const [{ id: lataId }] = await w.sql('SELECT id FROM instagram_beta_requests WHERE tenant_id = $1', [lata.tenantId]);
    const done = await w.console('POST', `/signup/beta-requests/${lataId}/tester-added`, { reason: 'Added' });
    assert.deepEqual([done.json.status, done.json.notified], ['tester_added', 'queued']);
    const again = await w.console('POST', `/signup/beta-requests/${lataId}/tester-added`, { reason: 'Again' });
    assert.equal(again.json.testerAddedAt, done.json.testerAddedAt, 'the first time is kept');
    const events = await w.sql(`SELECT kind, link FROM notification_events WHERE tenant_id = $1`, [lata.tenantId]);
    assert.deepEqual(events.filter((e) => e.kind === 'beta.tester_added').map((e) => e.link), ['/connect']);

    // Once the account is connected, the list says so (read from the account, never stored).
    await w.connectInstagram(lata.tenantId, `9${lata.tenantId}000`);
    const connected = await w.console('GET', '/signup/beta-requests?status=connected');
    assert.ok(connected.json.items.some((r) => r.id === lataId && r.status === 'connected'));
    assert.equal((await beta(lata)).json.request.status, 'connected');
  } finally {
    notify.channels = channels;
  }
});

// REVIEW-FIX-PIECE-C-2026-12-14: a notification that fails after the mark was saved is recorded (notified = 'failed'),
// the mark answers as saved, and the console's Send again (the same mark, asked again) tries the notification again.
test('a failed "you were added" notification is recorded, and Send again retries it', async () => {
  const notify = w.ctx.notify;
  const { channels, emit } = notify;
  notify.channels = () => ({ ...channels(), email: true });
  try {
    const neha = await owner({ name: 'Neha' });
    await join(neha, { igUsername: 'neha.prints' });
    const [{ id }] = await w.sql('SELECT id FROM instagram_beta_requests WHERE tenant_id = $1', [neha.tenantId]);
    notify.emit = async () => { throw new Error('outbox down'); };
    const marked = await w.console('POST', `/signup/beta-requests/${id}/tester-added`, { reason: 'Added in Meta' });
    assert.equal(marked.status, 200, JSON.stringify(marked.json));
    assert.deepEqual([marked.json.status, marked.json.notified], ['tester_added', 'failed'], 'the mark stands and the failure is on record');
    notify.emit = emit;
    const again = await w.console('POST', `/signup/beta-requests/${id}/tester-added`, { reason: 'Send again' });
    assert.deepEqual([again.status, again.json.notified, again.json.testerAddedAt], [200, 'queued', marked.json.testerAddedAt]);
    assert.equal((await w.sql(`SELECT count(*)::int AS n FROM notification_events WHERE tenant_id = $1 AND kind = 'beta.tester_added'`, [neha.tenantId]))[0].n, 1);
    // Sent once: asking again sends nothing more.
    await w.console('POST', `/signup/beta-requests/${id}/tester-added`, { reason: 'Again' });
    assert.equal((await w.sql(`SELECT count(*)::int AS n FROM notification_events WHERE tenant_id = $1 AND kind = 'beta.tester_added'`, [neha.tenantId]))[0].n, 1);
  } finally {
    notify.channels = channels;
    notify.emit = emit;
  }
  // A request that doesn't exist is 404, by any id.
  for (const missing of ['999999', '0', 'abc']) assert.equal((await w.console('POST', `/signup/beta-requests/${missing}/tester-added`, { reason: 'x' })).status, 404, missing);
  // The console offers Send again on a request whose notification failed.
  const page = read('console/src/platform/features/signup/beta.jsx');
  assert.match(page, /request\.notified === 'failed'/);
  assert.match(page, /Send again/);
});

test('withdrawing the marketing consent keeps a trace: when it was withdrawn', async () => {
  const om = await owner({ name: 'Om' });
  await join(om, { igUsername: 'om.decor', marketingConsent: true });
  const read1 = async () => (await w.sql('SELECT marketing_consent, marketing_consent_at, marketing_consent_withdrawn_at FROM instagram_beta_requests WHERE tenant_id = $1', [om.tenantId]))[0];
  const given = await read1();
  assert.deepEqual([given.marketing_consent, Boolean(given.marketing_consent_at), given.marketing_consent_withdrawn_at], [true, true, null]);
  await join(om, { igUsername: 'om.decor', marketingConsent: false });
  const withdrawn = await read1();
  assert.deepEqual([withdrawn.marketing_consent, withdrawn.marketing_consent_at], [false, null]);
  assert.ok(withdrawn.marketing_consent_withdrawn_at, 'the withdrawal is on record');
  // Sent again unticked, the first withdrawal time is kept; never given, nothing is withdrawn.
  await join(om, { igUsername: 'om.decor', marketingConsent: false });
  assert.equal(+(await read1()).marketing_consent_withdrawn_at, +withdrawn.marketing_consent_withdrawn_at);
  const pia = await owner({ name: 'Pia' });
  await join(pia, { igUsername: 'pia.home' });
  assert.equal((await w.sql('SELECT marketing_consent_withdrawn_at FROM instagram_beta_requests WHERE tenant_id = $1', [pia.tenantId]))[0].marketing_consent_withdrawn_at, null);
});

test('turning the setting off makes Connect Instagram work for everyone, with no other change', async () => {
  const sam = await owner({ name: 'Sam' });
  const before = await w.signup(sam, 'POST', '/instagram/connect', {});
  assert.equal((await w.console('PUT', '/signup/instagram-beta', { on: false })).status, 400, 'a reason is needed');
  const off = await w.console('PUT', '/signup/instagram-beta', { on: false, reason: 'Advanced Access granted' });
  assert.equal(off.status, 200, JSON.stringify(off.json));
  assert.equal(off.json.instagramBeta, false);
  assert.equal(off.json.mode, 'public', 'the sign-up mode is not touched');
  assert.equal((await w.sql(`SELECT count(*)::int AS n FROM audit_log WHERE tenant_id IS NULL AND action = 'signup.instagram_beta_set'`))[0].n, 1);
  try {
    assert.deepEqual((await beta(sam)).json, { on: false, request: null });
    const refused = await join(sam, { igUsername: 'sam.shop' });
    assert.deepEqual([refused.status, refused.json.reason], [409, 'instagram.beta_off']);
    const after = await w.signup(sam, 'POST', '/instagram/connect', {});
    assert.deepEqual([before.status, after.status], [200, 200], 'Connect Instagram starts Meta’s login with the setting on and off: the server never blocks it');
    assert.match(after.json.authorizeUrl, /^https:\/\//);
    // The setting is a super admin's alone.
    assert.deepEqual(platformRoutes['platform.setInstagramBeta'].platformRoles, ['super_admin']);
  } finally {
    await w.console('PUT', '/signup/instagram-beta', { on: true, reason: 'Back to beta for the next test run' });
  }
});

test('the pages: the beta step shows only while the setting is on and nothing was connected, the steps name Meta’s tester invite, and privacy covers what is stored', async () => {
  const { BETA_COPY, betaSteps, checkBeta, showBeta } = await import('../../../console/src/features/connect/beta.js');
  assert.equal(showBeta({ on: true }, { status: 'not_connected' }), true);
  assert.equal(showBeta({ on: false }, { status: 'not_connected' }), false, 'setting off: Connect works as before');
  assert.equal(showBeta({ on: true }, { status: 'active' }), false);
  assert.equal(showBeta({ on: true }, { status: 'reconnect_needed' }), false, 'an account connected before reconnects as usual');
  assert.equal(showBeta(undefined, { status: 'not_connected' }), false, 'a server that cannot say means no beta step');
  assert.deepEqual(Object.keys(checkBeta({ igUsername: '', phone: '' })), ['igUsername']);
  assert.deepEqual(checkBeta({ igUsername: '@shop.one', phone: '' }), {});
  assert.deepEqual(Object.keys(checkBeta({ igUsername: 'shop', phone: '12' })), ['phone']);
  assert.match(BETA_COPY.intro, /^Bhava is in beta\. Join the beta and we’ll add your Instagram account as a tester, usually within a day\.$/);
  assert.equal(BETA_COPY.consent, 'Send me early access and offers from Bhava');
  assert.ok(betaSteps({ igUsername: 'a', status: 'requested' }).some((s) => /Settings, then Apps and websites, then Tester invites/.test(s.text)));
  assert.ok(betaSteps({ igUsername: 'a', status: 'requested' }).some((s) => /tap Connect Instagram/.test(s.text)));

  // The connect page and the sign-up's Instagram step both put the beta step in front of Meta's login, and link on to products.
  for (const file of ['console/src/features/connect/ConnectPage.jsx', 'console/src/features/signup/SignupPage.jsx', 'apps/owner/src/features/connect/ConnectScreen.js', 'apps/owner/src/features/signup/SignupScreen.js']) {
    assert.match(read(file), /<Beta(Step|Card) connection=/, file);
  }
  assert.match(read('console/src/features/connect/BetaStep.jsx'), /explore = '\/products'/);

  const privacy = read('site/pages/privacy.html');
  assert.match(privacy, /Beta requests:<\/strong>[^<]*Instagram username[^<]*phone or WhatsApp[^<]*early access and offers/);
  assert.match(privacy, /only if you ticked that box/);
});
