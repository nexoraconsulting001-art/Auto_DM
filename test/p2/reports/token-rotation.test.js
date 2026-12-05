// R18-KEYS2 (provisional): the report emails' unsubscribe tokens are made with a dedicated stored key, kept across DATA_KEY
// rotations, so a link in an email sent before a rotation still works after the next report is sent. The key is stored only
// encrypted, sealed to its row and closed to the app role, and was seeded with the DATA_KEY derivation that made every token
// until then, so links already emailed keep working.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { SECRET_COLUMNS, secretBinding } from '../../../src/contracts/secrets.js';
import { createPreferences, hashToken } from '../../../src/modules/reports/preferences.js';
import { createSecretRotation } from '../../../src/modules/secret-rotation/index.js';
import { endBackgrounds } from '../../../src/platform/background.js';
import { createPlatform } from '../../../src/platform/index.js';
import { createSecrets, describeStored } from '../../../src/platform/secrets.js';
import { createApp } from '../../../src/server.js';
import { withTenant } from '../../../src/tenancy.js';
import { startApp } from '../../helpers.js';

let w;
before(async () => {
  w = await startApp();
});
after(() => w?.close());

const sql = (text, params) => w.db.platform.query(text, params);
const inShop = (fn) => withTenant(w.tenant, fn);
const TABLE = 'report_token_keys';

/** The token as it was made before R18-KEYS2: with a key derived from DATA_KEY itself. */
const legacyToken = (dataKey, tid, userId) => {
  const key = crypto.createHmac('sha256', dataKey).update('bhava.report-unsubscribe.v1').digest();
  return crypto.createHmac('sha256', key).update(`${tid}:${userId}`).digest('base64url');
};

/** What a report run does: everyone's choices first (before its transaction), then each person's token inside it. */
const issue = (prefs, db, userId) => inShop(async () => {
  await prefs.all();
  return db.tx((t) => prefs.issueToken(t, userId));
});

async function redeploy(config) {
  const db = { ...w.db };
  const drivers = createPlatform(config, { db });
  const app = createApp({ db, ig: w.ig, config, platform: drivers });
  return { db, config, ctx: app.locals.ctx, close: () => endBackgrounds([drivers]) };
}

test('R18-KEYS2: the report token key is stored only encrypted and sealed to its row, closed to the app role, and seeded so tokens already emailed still work', async () => {
  const [owner] = await sql('SELECT id FROM users WHERE tenant_id = $1 ORDER BY id LIMIT 1', [w.tenant.id]);
  const prefs = createPreferences(w.ctx);
  const token = await issue(prefs, w.db, owner.id);
  assert.equal(token, legacyToken(w.config.dataKey, w.tenant.id, owner.id), 'the same token the emails already carry');
  assert.equal(await issue(prefs, w.db, owner.id), token, 'the same token every time');

  assert.deepEqual(SECRET_COLUMNS.filter((c) => c.table === TABLE).map((c) => [c.column, c.kind, c.tenant]), [['key_enc', 'report', false]], 'a listed secret column, so the re-wrap walks it');
  const rows = await sql(`SELECT id, key_enc FROM ${TABLE}`);
  assert.equal(rows.length, 1);
  const secrets = w.ctx.platform.secrets;
  assert.equal(describeStored(rows[0].key_enc)?.keyId, secrets.currentKeyId, 'stored in the secrets envelope under DATA_KEY');
  const key = Buffer.from(secrets.decrypt(rows[0].key_enc, secretBinding(TABLE, 'key_enc', { id: 1 })), 'base64');
  assert.equal(key.length, 32);
  for (const form of [key.toString('base64'), key.toString('hex'), key.toString('base64url')]) assert.equal(rows[0].key_enc.includes(form), false, 'never in the clear');
  assert.throws(() => secrets.decrypt(rows[0].key_enc, secretBinding('shopper_hash_keys', 'key_enc', { id: 1 })), /another record/, 'sealed to its own row');
  await assert.rejects(inShop(() => w.db.query(`SELECT key_enc FROM ${TABLE}`)), /permission denied/, 'a business cannot read it');
  await assert.rejects(inShop(() => w.db.query(`INSERT INTO ${TABLE} (id, key_enc) VALUES (1, 'v2.x')`)), /permission denied/, 'nor write it');
  await assert.rejects(sql(`INSERT INTO ${TABLE} (id, key_enc) VALUES (2, $1)`, [rows[0].key_enc]), /check/i, 'one row only');
  assert.equal(rows[0].key_enc.includes(w.config.dataKey), false);
});

test('R18-KEYS2: after a full DATA_KEY rotation (re-wrap, then the old key retired) the next report carries the same token and a link emailed before the rotation still unsubscribes', async () => {
  const [owner] = await sql('SELECT id FROM users WHERE tenant_id = $1 ORDER BY id LIMIT 1', [w.tenant.id]);
  const emailed = await issue(createPreferences(w.ctx), w.db, owner.id);

  const next = crypto.randomBytes(32).toString('base64');
  const both = createSecrets({ dataKey: next, dataKeyOld: w.config.dataKey, secretsFormat: 'v2' });
  const rotation = createSecretRotation({ db: w.db, platform: { secrets: both } });
  for (let i = 0; i < 200 && (await rotation.step()).table; i++);
  assert.ok((await rotation.progress()).finished, 'the re-wrap finished');
  assert.deepEqual((await rotation.retirable()).remaining, [], 'nothing left under the old key');

  const b = await redeploy({ ...w.config, dataKey: next, dataKeyOld: '', secretsFormat: 'v2' });
  try {
    const prefs = createPreferences(b.ctx);
    // The next weekly report after the rotation: its token, written over the stored hash, is the one the earlier email carries.
    const fresh = await issue(prefs, b.db, owner.id);
    assert.equal(fresh, emailed, 'the next report carries the same link');
    const [row] = await sql('SELECT token_hash, weekly FROM report_preferences WHERE tenant_id = $1 AND user_id = $2', [w.tenant.id, owner.id]);
    assert.deepEqual([row.token_hash, row.weekly], [hashToken(emailed), true]);
    assert.deepEqual(await prefs.unsubscribe({ token: emailed, report: 'weekly' }), { ok: true }, 'the link emailed before the rotation still unsubscribes');
    const [after] = await sql('SELECT weekly, monthly FROM report_preferences WHERE tenant_id = $1 AND user_id = $2', [w.tenant.id, owner.id]);
    assert.deepEqual([after.weekly, after.monthly], [false, true]);
    assert.equal(describeStored((await sql(`SELECT key_enc FROM ${TABLE}`))[0].key_enc).keyId, both.currentKeyId, 'the key moved to the new master key');
  } finally {
    await b.close();
  }
});
