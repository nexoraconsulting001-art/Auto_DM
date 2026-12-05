// R18-KEYS (provisional): shopper hashes (the consent ledger, sign-in codes, erasure) and coupon per-customer keys are made
// with dedicated stored keys, kept across DATA_KEY rotations. Each key is stored only encrypted, sealed to its row and closed
// to the app role, and was seeded with the key derived from DATA_KEY that made every hash before it, so those still match.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { SECRET_COLUMNS, secretBinding } from '../../../src/contracts/secrets.js';
import { consentLinks } from '../../../src/modules/consent/index.js';
import { couponCustomerKeys, evaluate, redeem } from '../../../src/modules/coupons/rules.js';
import { createSecretRotation } from '../../../src/modules/secret-rotation/index.js';
import { shopperHashKey } from '../../../src/modules/shoppers/keys.js';
import { endBackgrounds } from '../../../src/platform/background.js';
import { createPlatform } from '../../../src/platform/index.js';
import { createSecrets, describeStored } from '../../../src/platform/secrets.js';
import { seededHashKey, storedKey } from '../../../src/platform/stored-keys.js';
import { createApp } from '../../../src/server.js';
import { withTenant } from '../../../src/tenancy.js';
import { OWNER } from '../../helpers.js';
import { browser, placeOrder, signInWithCode, world } from './support.js';

let w;
before(async () => {
  w = await world({ google: false });
});
after(() => w?.close());

const sql = (text, params) => w.app.db.platform.query(text, params);
const inShop = (fn) => withTenant(w.app.tenant, fn);
const hmac = (key, text) => crypto.createHmac('sha256', key).update(text).digest('hex');

/** The keys the hashes were made with before R18-KEYS: derived from DATA_KEY itself. */
const legacyShopperKey = (dataKey) => crypto.createHash('sha256').update(`shopper-hash-key\n${dataKey}`).digest();
const legacyCouponKey = (dataKey) => crypto.createHash('sha256').update(`coupon-customer\n${dataKey}`).digest();

const KEYS = [
  { table: 'shopper_hash_keys', kind: 'shopper', of: (ctx) => shopperHashKey({ db: ctx.db, config: ctx.config, secrets: ctx.platform.secrets })(), legacy: legacyShopperKey },
  { table: 'coupon_customer_keys', kind: 'coupon', of: (ctx) => couponCustomerKeys(ctx)(), legacy: legacyCouponKey },
];

test('R18-KEYS: the shopper and coupon keys are stored only encrypted and sealed to their row, closed to the app role, and seeded with the key the existing hashes were made with', async () => {
  const ctx = w.app.ctx;
  const secrets = ctx.platform.secrets;
  for (const { table, kind, of, legacy } of KEYS) {
    const key = await of(ctx);
    assert.equal(key.length, 32, table);
    assert.deepEqual(await of(ctx), key, `${table}: the same key every time`);
    assert.deepEqual(key, legacy(w.app.config.dataKey), `${table}: seeded with the DATA_KEY derivation, so every hash made before it still matches`);
    assert.deepEqual(SECRET_COLUMNS.filter((c) => c.table === table).map((c) => [c.column, c.kind, c.tenant]), [['key_enc', kind, false]], `${table} is a listed secret column, so the re-wrap walks it`);
    const rows = await sql(`SELECT id, key_enc FROM ${table}`);
    assert.equal(rows.length, 1, `${table}: one key`);
    assert.equal(describeStored(rows[0].key_enc)?.keyId, secrets.currentKeyId, `${table}: stored in the secrets envelope under DATA_KEY`);
    for (const form of [key.toString('base64'), key.toString('hex'), key.toString('base64url')]) assert.equal(rows[0].key_enc.includes(form), false, `${table}: never in the clear`);
    assert.deepEqual(Buffer.from(secrets.decrypt(rows[0].key_enc, secretBinding(table, 'key_enc', { id: 1 })), 'base64'), key);
    assert.throws(() => secrets.decrypt(rows[0].key_enc, secretBinding('payment_mark_keys', 'key_enc', { id: 1 })), /another record/, `${table}: sealed to its own row`);
    await assert.rejects(inShop(() => w.app.db.query(`SELECT key_enc FROM ${table}`)), /permission denied/, `${table}: a business cannot read it`);
    await assert.rejects(inShop(() => w.app.db.query(`INSERT INTO ${table} (id, key_enc) VALUES (1, 'v2.x')`)), /permission denied/, `${table}: nor write it`);
    await assert.rejects(sql(`INSERT INTO ${table} (id, key_enc) VALUES (2, $1)`, [rows[0].key_enc]), /check/i, `${table}: one row only`);
  }
  assert.notDeepEqual(await KEYS[0].of(ctx), await KEYS[1].of(ctx), 'each purpose has its own key');

  // Two makers at once keep one key; a stored key is refused without DATA_KEY, and only in a listed column.
  const table = 'shopper_hash_keys';
  const [before] = await sql(`SELECT key_enc FROM ${table}`);
  const raced = await Promise.all([1, 2].map(() => storedKey(w.app.db.platform, secrets, { table, name: 'test key', seed: () => crypto.randomBytes(32) })));
  assert.deepEqual(raced[0], raced[1]);
  assert.deepEqual(raced[0], await KEYS[0].of(ctx), 'an existing key is never replaced');
  assert.deepEqual(await sql(`SELECT key_enc FROM ${table}`), [before]);
  await assert.rejects(storedKey(w.app.db.platform, createSecrets({}), { table, name: 'test key', seed: () => crypto.randomBytes(32) }), /DATA_KEY/);
  await assert.rejects(storedKey(w.app.db.platform, secrets, { table: 'shoppers', name: 'test key', seed: () => crypto.randomBytes(32) }), /SECRET_COLUMNS/);
  await assert.rejects(storedKey(w.app.db.platform, secrets, { table, name: 'test key', seed: () => Buffer.alloc(16) }), /32 bytes/);
  // A DATA_KEY with no secrets store to keep the key in is refused, never hashed with a key a rotation would change.
  await assert.rejects(seededHashKey({ db: w.app.db, config: { dataKey: w.app.config.dataKey }, secrets: undefined }, { table, name: 'test key', label: 'x' })(), /DATA_KEY/);
  // In the middle of a rotation (DATA_KEY_OLD set) a stored key is read as usual, but a missing one is never made: the hashes
  // may have been made with the old key. payment_mark_keys has no row in this world, so it stands in for a missing key.
  const rotatingConfig = { ...w.app.config, dataKeyOld: crypto.randomBytes(32).toString('base64') };
  assert.deepEqual(await seededHashKey({ db: w.app.db, config: rotatingConfig, secrets }, { table, name: 'test key', label: 'shopper-hash-key' })(), await KEYS[0].of(ctx));
  assert.deepEqual(await sql('SELECT id FROM payment_mark_keys'), []);
  await assert.rejects(seededHashKey({ db: w.app.db, config: rotatingConfig, secrets }, { table: 'payment_mark_keys', name: 'test key', label: 'x' })(), /not stored yet.*DATA_KEY_OLD/);
  assert.deepEqual(await sql('SELECT id FROM payment_mark_keys'), [], 'nothing was made');
  // No DATA_KEY at all (a local run): derived from the session secret as before, and nothing is stored.
  const local = await seededHashKey({ db: w.app.db, config: { sessionSecret: 'local-secret' }, secrets: createSecrets({}) }, { table, name: 'test key', label: 'shopper-hash-key' })();
  assert.deepEqual(local, legacyShopperKey('local-secret'));
  assert.deepEqual(await sql(`SELECT key_enc FROM ${table}`), [before]);
});

/** A second app on the same database with another config: a deploy after DATA_KEY changed. */
async function redeploy(config) {
  const db = { ...w.app.db };
  const drivers = createPlatform(config, { db });
  const app = createApp({ db, ig: w.app.ig, config, platform: drivers });
  const server = app.listen(0);
  return {
    db, config, ctx: app.locals.ctx, base: `http://127.0.0.1:${server.address().port}`,
    async close() {
      server.close();
      await endBackgrounds([drivers]);
    },
  };
}

test('R18-KEYS: after a full DATA_KEY rotation (re-wrap, then the old key retired) consent, an opt-out, an unsubscribe link, an erasure match and a coupon per-customer limit still match', async () => {
  const ctx = w.app.ctx;
  const tid = w.app.tenant.id;
  const consent = ctx.platform.consent;
  const allows = (on, phone) => withTenant(w.app.tenant, () => on.ctx.platform.consent.allows({ purpose: 'marketing', channel: 'whatsapp', phone }));
  const marketingYes = (phone) => inShop(() => consent.record({ subject: { phone }, choices: [{ purpose: 'marketing', channel: 'whatsapp', granted: true }], noticeVersion: 1, source: 'checkout' }));

  // Before: written under the current DATA_KEY.
  await inShop(() => consent.notice());
  await marketingYes('+919800000001'); // a yes
  await marketingYes('+919800000002');
  await inShop(() => consent.revoke({ subject: { phone: '+919800000002' }, purpose: 'marketing', channel: 'whatsapp', source: 'reply' })); // an opt-out
  await marketingYes('+919800000003');
  const link = await inShop(() => consentLinks(ctx).unsubscribeUrl({ origin: 'https://shop.test', phone: '+919800000003', channel: 'whatsapp' }));
  // A ledger row written before the stored key existed: hashed with the key derived from DATA_KEY itself.
  await sql(`INSERT INTO consent_records (tenant_id, phone_hash, purpose, channel, granted, notice_version, source) VALUES ($1, $2, 'marketing', 'whatsapp', true, 1, 'checkout')`,
    [tid, hmac(legacyShopperKey(w.app.config.dataKey), `phone:${tid}\n+919800000004`)]);
  for (const phone of ['+919800000001', '+919800000003', '+919800000004']) assert.deepEqual(await allows(w.app, phone), { granted: true, answered: true, reason: 'granted' }, phone);
  assert.deepEqual(await allows(w.app, '+919800000002'), { granted: false, answered: true, reason: 'withdrawn' });

  // A shopper signs in with a code: the code's row is found by the phone's hash when they are erased.
  const shopperPhone = '9876501234';
  await signInWithCode(w, browser(w.app), shopperPhone);
  const [shopper] = await sql('SELECT id, phone FROM shoppers WHERE phone = $1', [`+91${shopperPhone}`]);
  assert.equal((await sql('SELECT id FROM shopper_otps WHERE tenant_id = $1', [tid])).length, 1);

  // A coupon once per customer, used once by this number; and a use counted before the stored key existed.
  await sql(`INSERT INTO coupons (tenant_id, code, kind, percent_bp, max_uses_per_customer) VALUES ($1, 'ONCE', 'percent', 1000, 1)`, [tid]);
  const [coupon] = await sql(`SELECT * FROM coupons WHERE tenant_id = $1 AND code = 'ONCE'`, [tid]);
  const used = await placeOrder(w.app.db, tid, { phone: '+919811112222', number: 'K-1' });
  await inShop(() => w.app.db.tx((t) => redeem(t, { coupon, orderId: used.id, phone: '+919811112222', discountPaise: 4990, customerKeys: couponCustomerKeys(ctx) })));
  const older = await placeOrder(w.app.db, tid, { phone: '+919811113333', number: 'K-2' });
  await sql(`INSERT INTO coupon_redemptions (tenant_id, coupon_id, order_id, customer_key, discount_paise) VALUES ($1, $2, $3, $4, 4990)`,
    [tid, coupon.id, older.id, hmac(legacyCouponKey(w.app.config.dataKey), `${tid}\n9811113333`)]);
  const check = (on, phone) => withTenant(w.app.tenant, () => evaluate(on.db, { code: 'once', lines: [{ productId: 1, linePaise: 49900 }], phone, customerKeys: couponCustomerKeys(on.ctx) }));
  for (const phone of ['+919811112222', '9811113333']) assert.deepEqual([(await check(w.app, phone)).applied, (await check(w.app, phone)).message], [false, 'You’ve already used this code.'], phone);

  // The runbook: a new DATA_KEY with the old one in DATA_KEY_OLD, the re-wrap of every stored secret, then the old key retired.
  const next = crypto.randomBytes(32).toString('base64');
  const both = createSecrets({ dataKey: next, dataKeyOld: w.app.config.dataKey, secretsFormat: 'v2' });
  const rotation = createSecretRotation({ db: w.app.db, platform: { secrets: both } });
  for (let i = 0; i < 200 && (await rotation.step()).table; i++);
  const progress = await rotation.progress();
  assert.ok(progress.finished, 'the re-wrap finished');
  assert.deepEqual(progress.columns.filter((c) => c.status !== 'done'), []);
  assert.deepEqual((await rotation.retirable()).remaining, [], 'nothing left under the old key');

  const b = await redeploy({ ...w.app.config, dataKey: next, dataKeyOld: '', secretsFormat: 'v2' });
  try {

    // Consent and the opt-out are found by phone, under the new DATA_KEY only.
    for (const phone of ['+919800000001', '+919800000004']) assert.deepEqual(await allows(b, phone), { granted: true, answered: true, reason: 'granted' }, `${phone}: the yes is still found`);
    assert.deepEqual(await allows(b, '+919800000002'), { granted: false, answered: true, reason: 'withdrawn' }, 'the opt-out is still found');
    // An unsubscribe link sent before the rotation still works, and its withdrawal lands on the same number.
    const path = new URL(link).pathname;
    const reader = browser({ base: b.base });
    assert.equal((await reader.request(path)).status, 200, 'the link sent before the rotation still opens');
    const tapped = await reader.request(path, { method: 'POST', form: {} });
    assert.equal(tapped.status, 200);
    assert.match(await tapped.text(), /Done/);
    assert.deepEqual(await allows(b, '+919800000003'), { granted: false, answered: true, reason: 'withdrawn' }, 'the unsubscribe withdrew that number’s yes');

    // A coupon once per customer stays used by both numbers; another number may still use it.
    for (const phone of ['+919811112222', '9811113333']) {
      const out = await check(b, phone);
      assert.deepEqual([out.applied, out.message], [false, 'You’ve already used this code.'], `${phone}: the use counted before the rotation still counts`);
    }
    assert.equal((await check(b, '+919811114444')).applied, true, 'a new customer can use it');

    // The seller erases the shopper: the sign-in code's row is matched by the phone's hash and removed.
    const login = await fetch(`${b.base}/api/v1/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(OWNER) });
    assert.equal(login.status, 201);
    const { token } = await login.json();
    const erased = await fetch(`${b.base}/api/v1/data-requests`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ shopperId: shopper.id, kind: 'erasure' }) });
    assert.equal(erased.status, 201);
    const request = await erased.json();
    assert.equal(request.status, 'completed');
    assert.equal(request.summary.codes, 1, 'the sign-in code was matched by the phone’s hash');
    assert.deepEqual(await sql('SELECT id FROM shopper_otps WHERE tenant_id = $1', [tid]), []);
    assert.deepEqual(await sql('SELECT id FROM shoppers WHERE id = $1', [shopper.id]), []);

    // The keys themselves: re-wrapped under the new master key, and the same bytes as before the rotation.
    for (const { table, of, legacy } of KEYS) {
      assert.equal(describeStored((await sql(`SELECT key_enc FROM ${table}`))[0]?.key_enc)?.keyId, both.currentKeyId, `${table} moved to the new master key`);
      assert.deepEqual(await of(b.ctx), legacy(w.app.config.dataKey), `${table}: the same key after the rotation`);
    }
  } finally {
    await b.close();
  }
});
