// The shared shopper profile (PRD 9.22) is behind a feature flag, off by default (decided 2026-11-30). With it off a
// shopper signs in at each store on their own: no shared profile is made, linked, reused or read, no "Continue as" at
// another store, and the platform's remember cookie is neither set nor honoured. Links from before migration 1005 are
// never used, even with the flag on, until proved again through the platform.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { shopperServices } from '../../../src/modules/shoppers/index.js';
import { signToken } from '../../../src/modules/shoppers/keys.js';
import { PLATFORM_HOST, browser, follow, placeOrder, setSharedProfile, signInWithCode, world } from './support.js';

const ASHA = '9876543210';
const STORE_A = 'default.bhava.test';
const home = { name: 'Asha K', phone: ASHA, line1: '12 MG Road', city: 'Pune', stateCode: '27', pincode: '411001' };

/** The code sent to `phone` and the WhatsApp number it went out from. */
async function lastSend(w, phone) {
  const digits = String(phone).replace(/[^0-9]/g, '');
  const { sent } = await w.wa.get('/sent');
  return sent.filter((m) => m.to === digits || m.to === `91${digits}`).at(-1);
}

async function phoneIdOf(w, tenantId) {
  return (await w.app.db.platform.query('SELECT phone_number_id FROM whatsapp_accounts WHERE tenant_id = $1', [tenantId]))[0].phone_number_id;
}

/** Signs `b` in at `host` with the code that store's own WhatsApp account sent, and lands it where the answer says. */
async function signInThere(w, b, host, phone) {
  const answer = await signInWithCode(w, b, phone);
  const to = new URL(answer.next, `https://${host}`);
  if (to.hostname === PLATFORM_HOST) await follow(b, await b.request(`${to.pathname}${to.search}`, { onHost: PLATFORM_HOST }), { from: PLATFORM_HOST });
  return answer;
}

/** Asha at store A, while the flag was on: signed in, an address saved, the shared profile agreed, remembered on the platform host. */
async function ashaSharedAtA(w) {
  const asha = browser(w.app, { host: STORE_A });
  const { csrf } = await signInWithCode(w, asha, ASHA);
  await asha.request('/api/store/addresses', { method: 'POST', json: home, headers: { 'x-shopper-csrf': csrf } });
  const notice = await shopperServices(w.app.ctx).shared.notice();
  const saved = await asha.request('/api/store/shared-profile', { method: 'POST', json: { noticeVersion: notice.version, agree: true }, headers: { 'x-shopper-csrf': csrf } });
  assert.equal(saved.status, 201);
  const hop = new URL((await saved.json()).redirect);
  assert.equal(hop.hostname, PLATFORM_HOST);
  await asha.request(`${hop.pathname}${hop.search}`, { onHost: PLATFORM_HOST });
  assert.ok(asha.cookies(PLATFORM_HOST).get('_shp'), 'Asha’s browser is remembered on the platform host');
  return { asha, csrf };
}

/** A store's way in with saved details, followed to the end. */
const sharedStart = async (b, host) => follow(b, await b.request('/auth/shared?next=%2Faccount', { onHost: host }), { from: host });

/** With the flag off, a store's "saved details" address goes straight to its own sign-in page: never the platform host, never "Continue as". */
function assertOwnSignInOnly(landed, host, message) {
  assert.ok(landed.trail.every((t) => t.host !== PLATFORM_HOST), `${message}: the platform host is never asked`);
  assert.ok(!landed.trail.some((t) => t.path.startsWith('/auth/shared/continue')), `${message}: no "Continue as"`);
  assert.deepEqual(landed.trail.at(-1), { host, path: '/login?next=%2Faccount' }, `${message}: the store’s own sign-in`);
}

test('flag off: a sign-in at another store reaches nothing of a shared profile made at store A', async () => {
  const w = await world({ google: false, sharedProfile: true });
  try {
    const other = await w.addStore('other', 'Other Store');
    const third = await w.addStore('third', 'Third Store');

    // Asha, at store A, said yes to the shared profile with an address while the flag was on.
    const { asha } = await ashaSharedAtA(w);
    // At the third store Asha has an order of her own.
    const [atThird] = await w.app.db.platform.query(`INSERT INTO shoppers (tenant_id, phone, phone_verified_at) VALUES ($1, '+919876543210', now()) RETURNING id`, [third.tenant.id]);
    await placeOrder(w.app.db, third.tenant.id, { shopperId: atThird.id, number: 'TH-1' });
    await setSharedProfile(w.app, false);

    // A browser signs in with Asha's number at the other store, by the code that store's own WhatsApp number sent.
    const b = browser(w.app, { host: other.host });
    const answer = await signInThere(w, b, other.host, ASHA);
    assert.equal((await lastSend(w, ASHA)).phoneId, await phoneIdOf(w, other.tenant.id), 'the code went out from the other store’s own number');
    assert.notEqual(new URL(answer.next, `https://${other.host}`).hostname, PLATFORM_HOST, 'a store-sent code does not make the platform remember this browser');
    assert.equal(b.cookies(PLATFORM_HOST).get('_shp'), undefined, 'no shared-profile cookie');

    // (a) Asha's addresses from store A are not offered at the other store.
    const items = (await (await b.request('/api/store/addresses', { onHost: other.host })).json()).items;
    assert.deepEqual(items.filter((a) => a.shared), [], 'no shared address reaches a store on its own code');
    assert.equal((await w.app.db.platform.query('SELECT count(*)::int AS n FROM shared_profile_links WHERE tenant_id = $1', [other.tenant.id]))[0].n, 0, 'no link to the profile');

    // (c) this browser is not Asha at the third store.
    assertOwnSignInOnly(await sharedStart(b, third.host), third.host, 'at the third store');

    // (d) withdrawing at the other store does not delete Asha's profile.
    const page = await (await b.request('/account', { onHost: other.host })).text();
    assert.doesNotMatch(page, /Saved details for other stores/, 'the other store offers no shared profile');
    const otherCsrf = /data-shopper-csrf="([^"]+)"/.exec(page)[1];
    await b.request('/api/store/shared-profile', { method: 'DELETE', onHost: other.host, headers: { 'x-shopper-csrf': otherCsrf } });
    assert.equal((await w.app.db.platform.query('SELECT count(*)::int AS n FROM shared_profiles'))[0].n, 1, 'Asha’s profile is still there');

    // Asha herself: her remember cookie is not honoured, at a store or asked of the platform host directly.
    assertOwnSignInOnly(await sharedStart(asha, third.host), third.host, 'Asha at the third store');
    const { shared } = shopperServices(w.app.ctx);
    const q = shared.signRequest(third.tenant.id, `https://${third.host}`, 'n0nce', '/account');
    const recognised = await asha.request(`/shared/recognise?q=${encodeURIComponent(q)}`, { onHost: PLATFORM_HOST });
    assert.equal(recognised.status, 303);
    assert.match(recognised.headers.get('location'), /\/auth\/shared\/callback\?none=1/, 'the platform host does not read the cookie for a store with the flag off');
    // And no data from other stores at store A either: only her own address there, and no hop to the platform.
    const own = (await (await asha.request('/api/store/addresses', { onHost: STORE_A })).json()).items;
    assert.deepEqual(own.map((a) => [a.line1, Boolean(a.shared)]), [['12 MG Road', false]]);
    const again = await signInWithCode(w, browser(w.app, { host: STORE_A }), ASHA);
    assert.notEqual(new URL(again.next, `https://${STORE_A}`).hostname, PLATFORM_HOST, 'no remember hop with the flag off');
    assert.doesNotMatch(await (await asha.request('/login', { onHost: third.host })).text(), /Continue without a code/, 'no saved-details button on the sign-in page');
  } finally {
    await w.close();
  }
});

test('flag off: a store-sent code makes no shared profile, and nothing is used at another store', async () => {
  const w = await world({ google: false });
  try {
    const other = await w.addStore('other', 'Other Store');
    const third = await w.addStore('third', 'Third Store');
    const [atThird] = await w.app.db.platform.query(`INSERT INTO shoppers (tenant_id, phone, phone_verified_at) VALUES ($1, '+919876543210', now()) RETURNING id`, [third.tenant.id]);
    await placeOrder(w.app.db, third.tenant.id, { shopperId: atThird.id, number: 'TH-1' });

    assert.deepEqual(await w.app.db.platform.query(`SELECT enabled, percent FROM feature_flags WHERE key = 'shoppers.shared_profile'`), [{ enabled: false, percent: 0 }], 'the flag is there, off');
    assert.equal(await shopperServices(w.app.ctx).shared.on(other.tenant.id), false, 'off by default');
    const b = browser(w.app, { host: other.host });
    const { csrf } = await signInWithCode(w, b, ASHA);
    const notice = await shopperServices(w.app.ctx).shared.notice();
    const made = await b.request('/api/store/shared-profile', { method: 'POST', json: { noticeVersion: notice.version, agree: true }, headers: { 'x-shopper-csrf': csrf } });
    assert.equal(made.status, 409, 'the shared profile is not offered while the flag is off');
    assert.match(await (await b.request('/account/shared-profile', { onHost: other.host })).text(), /isn’t available here yet/);
    const [profile] = await w.app.db.platform.query('SELECT phone_hash FROM shared_profiles');
    assert.ok(!profile?.phone_hash, 'a store-sent code never puts a phone on a shared profile');

    assertOwnSignInOnly(await sharedStart(b, third.host), third.host, 'at the third store');
    assert.equal(b.cookies(PLATFORM_HOST).get('_shp'), undefined);
    assert.equal((await w.app.db.platform.query('SELECT count(*)::int AS n FROM shopper_sessions WHERE tenant_id = $1', [third.tenant.id]))[0].n, 0, 'nobody is signed in at the third store');
  } finally {
    await w.close();
  }
});

test('flag off: the cash-on-delivery risk label is neither counted nor read, and comes back when it is on (S-103)', async () => {
  const w = await world({ google: false, sharedProfile: true });
  try {
    await ashaSharedAtA(w);
    const [shopper] = await w.app.db.platform.query('SELECT id FROM shoppers WHERE tenant_id = $1', [w.app.tenant.id]);
    const { shared } = shopperServices(w.app.ctx);
    await w.app.db.platform.query(`UPDATE shared_profiles SET cod_risk = 'high'`);
    assert.equal(await shared.codRisk(w.app.tenant.id, shopper.id), 'high');

    await setSharedProfile(w.app, false);
    assert.equal(await shared.on(w.app.tenant.id), false);
    assert.equal(await shared.codRisk(w.app.tenant.id, shopper.id), 'none', 'no label while the flag is off');
    assert.equal(await shared.recordCodOutcome(w.app.tenant.id, shopper.id, { refused: true }), false, 'nothing counted');
    assert.deepEqual(await w.app.db.platform.query('SELECT * FROM shared_cod_signals'), []);
    assert.deepEqual(await shared.addresses(w.app.tenant.id, shopper.id), []);
    assert.equal((await shared.status(w.app.tenant.id, shopper.id)).on, false);
    assert.equal(await shared.rememberTicket(w.app.tenant.id, shopper.id, `https://${STORE_A}/`), null);

    await setSharedProfile(w.app, true);
    assert.equal(await shared.codRisk(w.app.tenant.id, shopper.id), 'high', 'the flag on again: the label is back');
  } finally {
    await w.close();
  }
});

test('flag on: a link from before migration 1005 is never used until proved again through the platform', async () => {
  const w = await world({ google: false, sharedProfile: true });
  try {
    const other = await w.addStore('other', 'Other Store');
    const third = await w.addStore('third', 'Third Store');
    await ashaSharedAtA(w);
    const { shared } = shopperServices(w.app.ctx);

    // A link the other store made before migration 1005, marked untrusted by it.
    await signInThere(w, browser(w.app, { host: other.host }), other.host, ASHA);
    const [atOther] = await w.app.db.platform.query('SELECT id FROM shoppers WHERE tenant_id = $1', [other.tenant.id]);
    await w.app.db.platform.query(`UPDATE shared_profile_links SET proof = 'untrusted' WHERE tenant_id = $1`, [other.tenant.id]);

    // Signing in again with the store's own code neither uses nor repairs it.
    const b = browser(w.app, { host: other.host });
    const answer = await signInWithCode(w, b, ASHA);
    assert.notEqual(new URL(answer.next, `https://${other.host}`).hostname, PLATFORM_HOST, 'no remember hop on an untrusted link');
    assert.equal(b.cookies(PLATFORM_HOST).get('_shp'), undefined);
    const proofOf = async () => (await w.app.db.platform.query('SELECT proof FROM shared_profile_links WHERE tenant_id = $1', [other.tenant.id]))[0]?.proof;
    assert.equal(await proofOf(), 'untrusted');
    const items = (await (await b.request('/api/store/addresses', { onHost: other.host })).json()).items;
    assert.deepEqual(items.filter((a) => a.shared), [], 'no shared address on an untrusted link');
    assert.equal(await shared.rememberTicket(other.tenant.id, atOther.id, `https://${other.host}/`), null);
    assert.equal((await shared.status(other.tenant.id, atOther.id)).on, false);
    await w.app.db.platform.query(`UPDATE shared_profiles SET cod_risk = 'high'`);
    assert.equal(await shared.codRisk(other.tenant.id, atOther.id), 'none');
    assert.equal(await shared.recordCodOutcome(other.tenant.id, atOther.id, { refused: true }), false);
    const page = await (await b.request('/account', { onHost: other.host })).text();
    const csrf = /data-shopper-csrf="([^"]+)"/.exec(page)[1];
    const withdrawn = await b.request('/api/store/shared-profile', { method: 'DELETE', onHost: other.host, headers: { 'x-shopper-csrf': csrf } });
    assert.deepEqual(await withdrawn.json(), { on: false, removed: false }, 'an untrusted link cannot delete the profile');
    assert.equal((await w.app.db.platform.query('SELECT count(*)::int AS n FROM shared_profiles'))[0].n, 1);
    await shared.linkAfterSignIn({ tenantId: other.tenant.id, shopperId: atOther.id, phone: '+919876543210' });
    assert.equal(await proofOf(), 'untrusted', 'a store-sent code does not prove it again');

    // A remember cookie made before migration 1005 is not honoured; one made now is (the control).
    const [{ id: profileId }] = await w.app.db.platform.query('SELECT id FROM shared_profiles');
    const old = signToken(w.app.ctx.config, 'shared-cookie', { q: w.app.ctx.platform.secrets.encrypt(String(profileId)) }, 86_400_000);
    const holder = browser(w.app, { host: third.host });
    holder.cookies(PLATFORM_HOST).set('_shp', old);
    assert.ok((await sharedStart(holder, third.host)).trail.some((t) => t.host === third.host && /shared=none/.test(t.path)), 'an old cookie: "no saved details"');
    holder.cookies(PLATFORM_HOST).set('_shp', shared.rememberCookie(profileId));
    assert.ok((await sharedStart(holder, third.host)).trail.some((t) => t.path.startsWith('/auth/shared/continue')), 'a current cookie: "Continue as"');
  } finally {
    await w.close();
  }
});

test('flag on: a Google sign-in (the platform’s own client) makes an untrusted link usable again; a store code does not', async () => {
  const w = await world({ google: false, sharedProfile: true });
  try {
    const other = await w.addStore('other', 'Other Store');
    const { shared } = shopperServices(w.app.ctx);
    const [atA] = await w.app.db.platform.query(`INSERT INTO shoppers (tenant_id, phone, phone_verified_at, google_sub) VALUES ($1, '+919876543210', now(), 'g-asha') RETURNING id`, [w.app.tenant.id]);
    const notice = await shared.notice();
    await shared.consent({ tenantId: w.app.tenant.id, shopper: { id: atA.id, phone: '+919876543210' }, googleSub: 'g-asha', addresses: [home], noticeVersion: notice.version });
    assert.equal((await w.app.db.platform.query('SELECT proof FROM shared_profile_links WHERE tenant_id = $1', [w.app.tenant.id]))[0].proof, 'google');

    const [atOther] = await w.app.db.platform.query(`INSERT INTO shoppers (tenant_id, phone, phone_verified_at, google_sub) VALUES ($1, '+919876543210', now(), 'g-asha') RETURNING id`, [other.tenant.id]);
    await shared.linkAfterSignIn({ tenantId: other.tenant.id, shopperId: atOther.id, phone: '+919876543210' });
    const proofOf = async () => (await w.app.db.platform.query('SELECT proof FROM shared_profile_links WHERE tenant_id = $1', [other.tenant.id]))[0]?.proof;
    assert.equal(await proofOf(), 'store_code');
    await w.app.db.platform.query(`UPDATE shared_profile_links SET proof = 'untrusted' WHERE tenant_id = $1`, [other.tenant.id]);
    await shared.linkAfterSignIn({ tenantId: other.tenant.id, shopperId: atOther.id, phone: '+919876543210' });
    assert.equal(await proofOf(), 'untrusted');
    assert.deepEqual(await shared.addresses(other.tenant.id, atOther.id), []);
    await shared.linkAfterSignIn({ tenantId: other.tenant.id, shopperId: atOther.id, googleSub: 'g-asha' });
    assert.equal(await proofOf(), 'google', 'proved again through the platform');
    assert.deepEqual((await shared.addresses(other.tenant.id, atOther.id)).map((a) => a.line1), ['12 MG Road']);
    // With the flag off even a proved link gives nothing.
    await setSharedProfile(w.app, false);
    assert.deepEqual(await shared.addresses(other.tenant.id, atOther.id), []);
  } finally {
    await w.close();
  }
});
