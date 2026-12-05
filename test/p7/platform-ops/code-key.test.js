// R18-KEYS3 (provisional): platform recovery codes, a shopper app's store-review code and lead opt-out links are keyed with
// the stored code key (code_keys, migration 1052), so a SESSION_SECRET change leaves them working. Values made before it,
// in the SESSION_SECRET form, are still checked that way, on the verify path only, until they are made again. The key is
// stored only encrypted, sealed to its row and closed to the app role.
import { test } from 'node:test';
import crypto from 'node:crypto';
import { BUYER_ROUTES } from '../../../src/contracts/buyer-pages.js';
import { SECRET_COLUMNS, secretBinding } from '../../../src/contracts/secrets.js';
import { appReviewCodeHash, reviewCodeHashWith, reviewCodeMatches } from '../../../src/modules/app-api/sessions.js';
import { appConfigFor } from '../../../src/modules/app-config/index.js';
import { optOutToken } from '../../../src/modules/leads/rules.js';
import { hashRecoveryCode } from '../../../src/modules/platform-console/totp.js';
import { endBackgrounds } from '../../../src/platform/background.js';
import { codeSecret } from '../../../src/platform/code-key.js';
import { createPlatform } from '../../../src/platform/index.js';
import { describeStored } from '../../../src/platform/secrets.js';
import { createApp } from '../../../src/server.js';
import { withTenant } from '../../../src/tenancy.js';
import { CONSOLE_HOST, assert, hit, json, need, one, shopOn, sql, totp, unique, useBillingWorld } from '../spec-p7/support.js';

const world = useBillingWorld();
const ip = () => `203.0.${crypto.randomInt(0, 255)}.${crypto.randomInt(1, 250)}`;
const postTo = (app, path, body, from) => hit(app, path, { host: CONSOLE_HOST, method: 'POST', body, headers: { 'x-forwarded-for': from } });
const keyText = () => codeSecret({ db: world.db, secrets: world.secrets });
/** The app's context as the app-config service takes it, on this world's database and secrets store; made once. */
let ctxOnce;
const asCtx = () => (ctxOnce ??= { db: world.db, repos: {}, config: world.config, platform: { secrets: world.secrets } });

async function newOperator() {
  const email = `key${unique()}@team.example`.toLowerCase();
  await world.platform.platformUsers.create({ email, password: 'console-pass-1', role: 'support', name: 'Meera' });
  const { id } = await one(world, 'SELECT id FROM platform_users WHERE email = $1', [email]);
  return { email, id };
}
async function mailedCode(email) {
  const last = (await world.mail.get('/sent')).sent.filter((m) => m.to.includes(email)).at(-1);
  return /(?<!\d)(\d{6})(?!\d)/.exec(`${last.text}${last.html}`)?.[1];
}
async function ticketOn(app, email, from) {
  assert.equal((await postTo(app, '/sign-in/code', { email }, from)).status, 204);
  return json(need(await postTo(app, '/sign-in/verify', { email, code: await mailedCode(email) }, from), 200, 'The emailed code'));
}
async function enrol(app, email) {
  const from = ip();
  const first = await ticketOn(app, email, from);
  assert.equal(first.next, 'enrol');
  const res = need(await postTo(app, '/sign-in/totp', { ticket: first.ticket, code: totp(first.enrol.secret) }, from), 200, 'Enrolling');
  return json(res).recoveryCodes;
}
/**
 * A sign-in ticket on `app`; tries(code) answers the HTTP status of the authenticator step with a recovery code. A ticket
 * takes up to five wrong tries and is spent by a right one; an address gets five emailed codes in 15 minutes, so the
 * tries that are refused share one ticket.
 */
async function signInOn(app, email) {
  const from = ip();
  const { ticket } = await ticketOn(app, email, from);
  return { tries: async (code) => (await postTo(app, '/sign-in/totp', { ticket, code }, from)).status };
}

/** A second web server on the same database whose SESSION_SECRET has changed. */
async function changedSecret() {
  const config = { ...world.config, sessionSecret: `changed-${crypto.randomBytes(16).toString('hex')}` };
  const db = { ...world.db };
  const platform = createPlatform(config, { db });
  const app = createApp({ db, ig: world.ig, config, platform });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  return {
    port: server.address().port, config, ctx: app.locals.ctx,
    async close() {
      server.closeAllConnections();
      await new Promise((resolve) => { server.close(resolve); });
      await endBackgrounds([platform]);
      await platform.queue.close();
    },
  };
}

test('R18-KEYS3: the code key is stored only encrypted and sealed to its row, closed to the app role; new recovery codes are keyed with it and never stored in plaintext', async () => {
  const { email, id } = await newOperator();
  const codes = await enrol(world, email);
  assert.equal(codes.length, 10);
  const rows = await sql(world, 'SELECT id, key_enc FROM code_keys');
  assert.equal(rows.length, 1, 'one key');
  const secrets = world.secrets;
  assert.deepEqual(SECRET_COLUMNS.filter((c) => c.table === 'code_keys').map((c) => [c.column, c.kind, c.tenant]), [['key_enc', 'code', false]], 'a listed secret column, so the re-wrap walks it');
  assert.equal(describeStored(rows[0].key_enc)?.keyId, secrets.currentKeyId, 'stored in the secrets envelope under DATA_KEY');
  const key = Buffer.from(secrets.decrypt(rows[0].key_enc, secretBinding('code_keys', 'key_enc', { id: 1 })), 'base64');
  assert.equal(key.length, 32);
  for (const form of [key.toString('base64'), key.toString('hex'), key.toString('base64url')]) assert.equal(rows[0].key_enc.includes(form), false, 'never in the clear');
  assert.throws(() => secrets.decrypt(rows[0].key_enc, secretBinding('payment_mark_keys', 'key_enc', { id: 1 })), /another record/, 'sealed to its own row');
  const shop = await shopOn(world);
  await assert.rejects(withTenant({ id: shop.tenantId }, () => world.db.query('SELECT key_enc FROM code_keys')), /permission denied/, 'a business cannot read it');
  await assert.rejects(withTenant({ id: shop.tenantId }, () => world.db.query(`INSERT INTO code_keys (id, key_enc) VALUES (1, 'v2.x')`)), /permission denied/, 'nor write it');
  await assert.rejects(sql(world, 'INSERT INTO code_keys (id, key_enc) VALUES (2, $1)', [rows[0].key_enc]), /check/i, 'one row only');

  const stored = await sql(world, 'SELECT code_hash, keyed FROM platform_recovery_codes WHERE platform_user_id = $1 ORDER BY id', [id]);
  assert.equal(stored.length, 10);
  assert.ok(stored.every((r) => r.keyed === true), 'every new code is keyed with the code key');
  const text = key.toString('base64');
  assert.deepEqual(stored.map((r) => r.code_hash).sort(), codes.map((c) => hashRecoveryCode(text, c)).sort(), 'only the keyed hash is stored');
  for (const code of codes) {
    assert.equal(JSON.stringify(stored).includes(code), false, 'never the code itself');
    assert.equal(stored.some((r) => r.code_hash === hashRecoveryCode(world.config.sessionSecret, code)), false, 'not the SESSION_SECRET form');
  }
});

test('R18-KEYS3: a recovery code made after the change works after SESSION_SECRET changes; an older-form code works until it is made again, and never stands in for a keyed one', async () => {
  const fresh = await newOperator();
  const codes = await enrol(world, fresh.email);

  // Codes made before the code key: keyed false, in the SESSION_SECRET form.
  const older = await newOperator();
  await enrol(world, older.email);
  const legacy = ['abcd-efgh-jkmn', 'pqrs-tuvw-xyz2', 'k7pd-3mwq-x2hn'];
  await sql(world, 'DELETE FROM platform_recovery_codes WHERE platform_user_id = $1', [older.id]);
  for (const code of legacy) await sql(world, 'INSERT INTO platform_recovery_codes (platform_user_id, code_hash, keyed) VALUES ($1, $2, false)', [older.id, hashRecoveryCode(world.config.sessionSecret, code)]);
  assert.equal(await (await signInOn(world, older.email)).tries(legacy[0]), 200, 'an older-form code still verifies');
  const refusedOnA = await signInOn(world, older.email);
  assert.equal(await refusedOnA.tries(legacy[0]), 400, 'once');
  // The older form is checked only against a row in that form: the same hash marked keyed is refused.
  await sql(world, 'UPDATE platform_recovery_codes SET keyed = true WHERE platform_user_id = $1 AND code_hash = $2', [older.id, hashRecoveryCode(world.config.sessionSecret, legacy[1])]);
  assert.equal(await refusedOnA.tries(legacy[1]), 400, 'a SESSION_SECRET hash never passes as a keyed one');

  const b = await changedSecret();
  try {
    assert.equal(await (await signInOn(b, fresh.email)).tries(codes[0]), 200, 'a code made with the code key works after SESSION_SECRET changed');
    assert.equal(await (await signInOn(b, fresh.email)).tries(codes[0]), 400, 'and still only once');
    assert.equal(await (await signInOn(b, older.email)).tries(legacy[2]), 400, 'the older form ends with the old SESSION_SECRET (rotate-session-secret.md)');
  } finally {
    await b.close();
  }

  // Made again (enrolling again, as the runbook says): the older codes are gone and the new ones are keyed.
  await sql(world, 'UPDATE platform_users SET totp_enrolled_at = NULL WHERE id = $1', [older.id]);
  const renewed = await enrol(world, older.email);
  assert.deepEqual((await sql(world, 'SELECT DISTINCT keyed FROM platform_recovery_codes WHERE platform_user_id = $1', [older.id])).map((r) => r.keyed), [true]);
  const last = await signInOn(world, older.email);
  assert.equal(await last.tries(legacy[2]), 400, 'an older code no longer works once the codes are made again');
  assert.equal(await last.tries(renewed[0]), 200);
});

test('R18-KEYS3: a store-review code saved after the change matches after SESSION_SECRET changes; one saved before still matches until it is saved again', async () => {
  const shop = await shopOn(world);
  const tenant = { id: shop.tenantId };
  const phone = '+919999912345';
  const keys = (config) => ({ db: world.db, secrets: world.secrets, config });
  const rowOf = () => one(world, 'SELECT review_enabled, review_phone, review_code_hash, review_code_keyed FROM app_configs WHERE tenant_id = $1', [shop.tenantId]);
  const changed = { ...world.config, sessionSecret: 'changed-session-secret-value' };

  await withTenant(tenant, () => appConfigFor(asCtx()).setReviewAccess({ phone, code: '246810', enabled: true }, 'test'));
  const saved = await rowOf();
  assert.equal(saved.review_code_keyed, true);
  assert.equal(saved.review_code_hash, reviewCodeHashWith(await keyText(), { tenantId: shop.tenantId, phone, code: '246810' }), 'keyed with the code key');
  assert.notEqual(saved.review_code_hash, appReviewCodeHash(world.config, { tenantId: shop.tenantId, phone, code: '246810' }), 'not the SESSION_SECRET form');
  assert.equal(saved.review_code_hash.includes('246810'), false);
  await withTenant(tenant, async () => {
    assert.equal(await reviewCodeMatches(keys(world.config), saved, { phone, code: '246810' }), true);
    assert.equal(await reviewCodeMatches(keys(changed), saved, { phone, code: '246810' }), true, 'it survives a SESSION_SECRET change');
    assert.equal(await reviewCodeMatches(keys(changed), saved, { phone, code: '246811' }), false, 'a wrong code');
    assert.equal(await reviewCodeMatches(keys(changed), saved, { phone: '+919999912346', code: '246810' }), false, 'another number');
  });

  // Saved before the change: the SESSION_SECRET form, keyed false.
  await sql(world, 'UPDATE app_configs SET review_code_hash = $2, review_code_keyed = false WHERE tenant_id = $1', [shop.tenantId, appReviewCodeHash(world.config, { tenantId: shop.tenantId, phone, code: '135790' })]);
  const older = await rowOf();
  await withTenant(tenant, async () => {
    assert.equal(await reviewCodeMatches(keys(world.config), older, { phone, code: '135790' }), true, 'an older-form code still matches');
    assert.equal(await reviewCodeMatches(keys(world.config), older, { phone, code: '135791' }), false);
    assert.equal(await reviewCodeMatches(keys(changed), older, { phone, code: '135790' }), false, 'until SESSION_SECRET changes (rotate-session-secret.md)');
    assert.equal(await reviewCodeMatches(keys(world.config), { ...older, review_code_keyed: true }, { phone, code: '135790' }), false, 'a SESSION_SECRET hash never passes as a keyed one');
  });
  // Saved again: keyed.
  await withTenant(tenant, () => appConfigFor(asCtx()).setReviewAccess({ phone, code: '135790', enabled: true }, 'test'));
  const again = await rowOf();
  assert.equal(again.review_code_keyed, true);
  await withTenant(tenant, async () => assert.equal(await reviewCodeMatches(keys(changed), again, { phone, code: '135790' }), true));
});

test('R18-KEYS3: a lead opt-out link made with the code key opens after SESSION_SECRET changes; one in the SESSION_SECRET form opens until then', async () => {
  const shop = await shopOn(world);
  const path = BUYER_ROUTES.leadOptOut.path;
  const open = (app, token) => hit(app, `${path}?t=${encodeURIComponent(token)}`, { host: shop.host });
  const keyed = optOutToken(await keyText(), shop.tenantId, 4242);
  const older = optOutToken(world.config.sessionSecret, shop.tenantId, 4243);
  assert.equal((await open(world, keyed)).status, 200);
  assert.equal((await open(world, older)).status, 200, 'a link shown before the code key still opens');
  assert.equal((await open(world, `${keyed.slice(0, -2)}xx`)).status, 404);
  const b = await changedSecret();
  try {
    assert.equal((await open(b, keyed)).status, 200, 'a link made with the code key opens after SESSION_SECRET changed');
    assert.equal((await open(b, older)).status, 404, 'the older form ends with the old SESSION_SECRET (rotate-session-secret.md)');
  } finally {
    await b.close();
  }
});
