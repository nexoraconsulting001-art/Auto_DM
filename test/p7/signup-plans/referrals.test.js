// PRD 5.20 (F-129): each account's referral link in admin, the referral written at sign-up, credited once when the referred
// account starts a paid plan, self-referrals blocked (the same person or phone, Instagram account or payment method), and
// never a referral link inside a DM.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { SECRET_COLUMNS, secretBinding } from '../../../src/contracts/secrets.js';
import { notePaymentMethod, normalizeReferralCode, paymentMarkKey, platformLinkIn, recordReferral, referralLinkHook } from '../../../src/modules/referrals/index.js';
import { referralCodesRepo } from '../../../src/modules/referrals/repo.js';
import { createSecretRotation } from '../../../src/modules/secret-rotation/index.js';
import { createSecrets, describeStored } from '../../../src/platform/secrets.js';
import { withTenant } from '../../../src/tenancy.js';
import { api, automationBody, call, random10, world } from './support.js';

let w;
before(async () => {
  w = await world();
  await w.setMode('public');
  await w.sql('UPDATE billing_settings SET referral_reward_paise = 50000');
});
after(() => w?.close());

/** A referrer: a person who signed up, with their business and its code from referrals.get. */
async function referrer(name = 'Referrer Shop') {
  const who = await w.person();
  const { started } = await w.signUp(who, { name });
  const tenantId = started.json.tenantId;
  const headers = { ...who.headers, 'x-tenant-id': String(tenantId) };
  const mine = await call(w, '/api/v1/referrals', { headers });
  assert.equal(mine.status, 200, JSON.stringify(mine.json));
  return { who, tenantId, code: mine.json.code, link: mine.json.link, get: async () => (await call(w, '/api/v1/referrals', { headers })).json };
}

const referralOf = async (referredTenantId) => (await w.sql('SELECT tenant_id, state, block_reason, reward_paise, credited_at FROM seller_referrals WHERE referred_tenant_id = $1', [referredTenantId]))[0];

test('F-129: the link carries the code to the sign-up page; a referred account is credited once, on its first paid plan, and the referrer sees counts only', async () => {
  const ravi = await referrer();
  assert.match(ravi.code, /^[a-z0-9]{6,20}$/);
  assert.equal(ravi.link, `https://app.bhava.test/signup?ref=${ravi.code}`);
  const empty = await ravi.get();
  assert.deepEqual([empty.counts, empty.creditedPaise, empty.rewardPaise], [{ pending: 0, credited: 0, blocked: 0 }, 0, 50000]);

  // The code arrives with the page (?ref=) and is kept with the run.
  const friend = await w.person();
  const { started } = await w.signUp(friend, { name: 'Friend Shop', ref: ravi.code });
  assert.equal(started.status, 201);
  const referred = started.json.tenantId;
  assert.deepEqual(Object.values(await referralOf(referred)).slice(0, 3), [ravi.tenantId, 'pending', ''], 'a pending referral carries no block reason');
  // User decision 2026-11-27 (M-10): a referral is credited only once the referred business has connected an Instagram
  // account of its own (not the referrer's) and paid. Here it connects one first; test/final/money/referral-credit.test.js
  // covers paying first and the referrer's own account.
  await w.connectInstagram(referred, 'IG-FRIEND-SHOP');

  // A gift from the console is not a paid plan.
  await w.changePlan(referred, 't1', { source: 'console' });
  assert.equal((await referralOf(referred)).state, 'pending');
  // The paid event, delivered three times and once more after a plan change: one credit.
  await w.changePlan(referred, 't1', { source: 'billing', actor: 'billing' });
  await w.changePlan(referred, 't1', { source: 'billing', actor: 'billing' });
  await Promise.all([w.changePlan(referred, 't2', { source: 'billing', actor: 'billing' }), w.changePlan(referred, 't2', { source: 'owner', actor: 'user:9' })]);
  const credited = await referralOf(referred);
  assert.deepEqual([credited.state, Number(credited.reward_paise)], ['credited', 50000]);
  const firstCredit = credited.credited_at;
  await w.changePlan(referred, 'free', { source: 'billing', actor: 'billing' });
  await w.changePlan(referred, 't3', { source: 'billing', actor: 'billing' });
  assert.deepEqual((await referralOf(referred)).credited_at, firstCredit, 'credited at most once');

  const seen = await ravi.get();
  assert.deepEqual([seen.counts.credited, seen.creditedPaise], [1, 50000]);
  assert.equal(JSON.stringify(seen).includes('Friend Shop'), false, 'nothing of the referred business is shown');

  // A second code later changes nothing: an account is referred once.
  const other = await referrer('Other Referrer');
  await w.sql(`UPDATE signup_runs SET referral_code = $1 WHERE tenant_id = $2`, [other.code, referred]);
  assert.equal((await referralOf(referred)).tenant_id, ravi.tenantId);
});

test('self-referrals are blocked: the same person, the same Instagram account, the same payment method', async () => {
  // The same person signing up a second business with their own code.
  const meera = await referrer('Meera Main');
  // Her first sign-up finished, so this is a second business and not a resume of the first (SIGNUP-SAME-PERSON).
  await w.sql('UPDATE signup_runs SET finished_at = now() WHERE tenant_id = $1', [meera.tenantId]);
  const again = await w.signUp(meera.who, { name: 'Meera Second', referralCode: meera.code });
  assert.equal(again.started.status, 201);
  assert.deepEqual([(await referralOf(again.started.json.tenantId)).state, (await referralOf(again.started.json.tenantId)).block_reason], ['blocked', 'same_phone']);
  await w.changePlan(again.started.json.tenantId, 't1', { source: 'billing', actor: 'billing' });
  assert.equal((await referralOf(again.started.json.tenantId)).state, 'blocked', 'a blocked referral is never credited');

  // The same Instagram account, on a referred account made by someone else.
  const kiran = await referrer('Kiran Main');
  await w.connectInstagram(kiran.tenantId, 'IG-KIRAN');
  await w.sql(`DELETE FROM ig_accounts WHERE ig_user_id = 'IG-KIRAN'`);
  const alt = await w.signUp(await w.person(), { name: 'Kiran Alt', referralCode: kiran.code });
  const altId = alt.started.json.tenantId;
  assert.equal((await referralOf(altId)).state, 'pending');
  await w.changePlan(altId, 't1', { source: 'console' }); // paid by gift, so the Free claim is not in the way
  await w.connectInstagram(altId, 'IG-KIRAN');
  assert.deepEqual([(await referralOf(altId)).state, (await referralOf(altId)).block_reason], ['blocked', 'same_instagram']);

  // The same payment method.
  const sana = await referrer('Sana Main');
  const sanaAlt = (await w.signUp(await w.person(), { name: 'Sana Alt', referralCode: sana.code })).started.json.tenantId;
  await notePaymentMethod(w.db, { tenantId: sana.tenantId, fingerprint: 'card-fp-1', key: 'test-key' });
  await notePaymentMethod(w.db, { tenantId: sanaAlt, fingerprint: 'card-fp-1', key: 'test-key' });
  assert.deepEqual([(await referralOf(sanaAlt)).state, (await referralOf(sanaAlt)).block_reason], ['blocked', 'same_payment_method']);
  const marks = await w.sql('SELECT mark_hash FROM seller_payment_marks WHERE tenant_id = $1', [sanaAlt]);
  assert.equal(JSON.stringify(marks).includes('card-fp-1'), false, 'only a keyed hash is kept');
  const counts = (await sana.get()).counts;
  assert.deepEqual(counts, { pending: 0, credited: 0, blocked: 1 });

  // A business's own rows only: one referrer cannot read another's referrals.
  const rows = await w.sql('SELECT count(*)::int AS n FROM seller_referrals WHERE tenant_id = $1', [sana.tenantId]);
  assert.equal(rows[0].n, 1);
});

test('no DM carries a referral link or a link to the platform, on any plan', async () => {
  const token = await w.ownerToken();
  const code = (await w.sql('SELECT code FROM seller_referral_codes LIMIT 1'))[0].code;
  for (const plan of ['free', 't3']) {
    await w.changePlan(w.tenant.id, plan);
    for (const [n, extra] of [
      [80, { linkUrl: `https://partner.example/join?ref=${code}` }],
      [81, { variants: [{ label: 'A', body: `Join me at https://app.bhava.test/signup?ref=${code}` }] }],
      [82, { linkUrl: 'https://admin.bhava.test/console' }],
    ]) {
      const made = await api(w, token, 'POST', '/automations', automationBody(n + (plan === 'free' ? 0 : 10), extra));
      if (made.status !== 201) {
        assert.equal(made.json.reason, 'content.bhava_promo', JSON.stringify(made.json));
        continue;
      }
      const live = await api(w, token, 'POST', `/automations/${made.json.id}/state`, { state: 'live' });
      assert.deepEqual([live.status, live.json.reason], [400, 'content.bhava_promo'], JSON.stringify(live.json));
      await api(w, token, 'DELETE', `/automations/${made.json.id}`);
    }
  }
});

const auditOf = async (tenantId) => (await w.sql(`SELECT details FROM audit_log WHERE tenant_id = $1 AND action = 'business.created' ORDER BY id DESC LIMIT 1`, [tenantId]))[0]?.details;

test('a code that is nobody’s, or the business’s own, records nothing and sign-up goes on; the audit says whether a sign-up was referred', async () => {
  // A well-formed code no business has.
  const stray = await w.signUp(await w.person(), { name: 'Stray Code Shop', referralCode: 'zz9zz9zz9' });
  assert.equal(stray.started.status, 201, JSON.stringify(stray.started.json));
  assert.equal(await referralOf(stray.started.json.tenantId), undefined);
  assert.equal((await auditOf(stray.started.json.tenantId)).referred, false);

  // The business's own code: a first sign-in's empty Free business reads its code, then sign-up adopts that business.
  const self = await w.person();
  const [{ tenant_id: own }] = await w.sql(`SELECT tenant_id FROM users WHERE person_id = $1 AND role = 'owner'`, [self.personId]);
  const ownCode = (await call(w, '/api/v1/referrals', { headers: { ...self.headers, 'x-tenant-id': String(own) } })).json.code;
  assert.equal(normalizeReferralCode(ownCode), ownCode);
  const adopted = await w.signUp(self, { name: 'Own Code Shop', referralCode: ownCode });
  assert.equal(adopted.started.status, 201, JSON.stringify(adopted.started.json));
  assert.equal(adopted.started.json.tenantId, Number(own), 'sign-up did not adopt the first business');
  assert.equal(await referralOf(own), undefined, 'a business referred itself');
  assert.equal((await auditOf(own)).referred, false);

  // A referred sign-up's audit says so.
  const ravi = await referrer('Audit Referrer');
  const friend = (await w.signUp(await w.person(), { name: 'Audit Friend', referralCode: ravi.code })).started.json.tenantId;
  assert.equal((await referralOf(friend)).state, 'pending');
  assert.equal((await auditOf(friend)).referred, true);
});

test('a code as typed by hand is the code; a referral is written once, and a later code for the same business changes nothing', async () => {
  assert.equal(normalizeReferralCode('  K7M2P9XW '), 'k7m2p9xw');
  assert.deepEqual([normalizeReferralCode(undefined), normalizeReferralCode(null), normalizeReferralCode('not a code'), normalizeReferralCode('abc')], ['', '', '', '']);

  const first = await referrer('Once Referrer A');
  const second = await referrer('Once Referrer B');
  const plain = (await w.signUp(await w.person(), { name: 'Plain Shop' })).started.json.tenantId;
  assert.equal(await referralOf(plain), undefined);
  const personId = Number((await w.sql(`SELECT person_id FROM users WHERE tenant_id = $1 AND role = 'owner'`, [plain]))[0].person_id);
  assert.deepEqual(await recordReferral(w.db.platform, { code: first.code, referredTenantId: plain, personId }), { referrerId: first.tenantId, state: 'pending' });
  assert.equal(await recordReferral(w.db.platform, { code: second.code, referredTenantId: plain, personId }), null, 'a second code made a referral');
  assert.equal((await referralOf(plain)).tenant_id, first.tenantId);
  // Its own code, however it gets here, is no referral.
  assert.equal(await recordReferral(w.db.platform, { code: first.code, referredTenantId: first.tenantId, personId }), null);
});

test('a phone of the referred person on one of the referrer’s seller accounts blocks the referral, whoever that account belongs to', async () => {
  const boss = await referrer('Boss Shop');
  const phone = random10();
  const staff = await w.person(phone);
  // A staff seat on the referrer's business, held under the same number but not (yet) linked to the person.
  await w.sql(`INSERT INTO users (tenant_id, name, phone, email, password_hash, role) VALUES ($1, 'Shop Staff', $2, '', NULL, 'staff')`, [boss.tenantId, phone]);
  const own = (await w.signUp(staff, { name: 'Staff Own Shop', referralCode: boss.code })).started.json.tenantId;
  const row = await referralOf(own);
  assert.deepEqual([row.tenant_id, row.state, row.block_reason], [boss.tenantId, 'blocked', 'same_phone']);
});

test('a payment without a method mark is not a shared method; the mark is keyed by the key given', async () => {
  const sana = await referrer('Blank Mark Referrer');
  const alt = (await w.signUp(await w.person(), { name: 'Blank Mark Alt', referralCode: sana.code })).started.json.tenantId;
  // A netbanking payment has no card or UPI id: nothing is noted, so two such payers are not one person.
  for (const fingerprint of ['', '   ', undefined, null]) {
    assert.equal(await notePaymentMethod(w.db, { tenantId: sana.tenantId, fingerprint, key: 'test-key' }), false, `noted ${JSON.stringify(fingerprint)}`);
    assert.equal(await notePaymentMethod(w.db, { tenantId: alt, fingerprint, key: 'test-key' }), false);
  }
  assert.deepEqual(await w.sql('SELECT tenant_id FROM seller_payment_marks WHERE tenant_id = ANY($1::int[])', [[sana.tenantId, alt]]), []);
  assert.deepEqual([(await referralOf(alt)).state, (await referralOf(alt)).block_reason], ['pending', '']);

  // The same method under two keys is two marks: the key is what the hash is keyed with.
  const markOf = async (tenantId, key) => {
    assert.equal(await notePaymentMethod(w.db, { tenantId, fingerprint: 'card-fp-keyed', key }), true);
    return (await w.sql('SELECT mark_hash FROM seller_payment_marks WHERE tenant_id = $1', [tenantId]))[0].mark_hash;
  };
  const one = await markOf((await referrer('Key One')).tenantId, 'key-one');
  const two = await markOf((await referrer('Key Two')).tenantId, 'key-two');
  assert.notEqual(one, two, 'a mark does not depend on its key');
  // R18-MARK (provisional): there is no default key any more. A mark without its key is refused and nothing is written.
  const none = (await referrer('Key None')).tenantId;
  for (const key of [undefined, null, '', Buffer.alloc(0)]) {
    await assert.rejects(notePaymentMethod(w.db, { tenantId: none, fingerprint: 'card-fp-keyed', key }), /mark key/, `key ${JSON.stringify(key)}`);
  }
  assert.deepEqual(await w.sql('SELECT mark_hash FROM seller_payment_marks WHERE tenant_id = $1', [none]), []);
});

/** A mark in the form written before migration 1046: the fixed key that was in the repository. */
const oldFormMark = (fingerprint) => crypto.createHmac('sha256', 'bhava-payment-marks').update(fingerprint).digest('hex');

test('R18-MARK: the mark key is made once, stored only encrypted and sealed to its row, closed to the app role, and a mark made with it cannot be made with the old fixed key', async () => {
  const secrets = w.ctx.platform.secrets;
  const key = await paymentMarkKey(w.db.platform, secrets);
  assert.equal(key.length, 32);
  assert.deepEqual(await paymentMarkKey(w.db.platform, secrets), key, 'the same key every time');
  const rows = await w.sql('SELECT id, key_enc FROM payment_mark_keys');
  assert.equal(rows.length, 1);
  assert.equal(describeStored(rows[0].key_enc)?.keyId, secrets.currentKeyId, 'stored in the secrets envelope under DATA_KEY');
  assert.equal(rows[0].key_enc.includes(key.toString('base64')), false, 'never in the clear');
  assert.throws(() => secrets.decrypt(rows[0].key_enc, secretBinding('ig_accounts', 'access_token_enc', { tenant_id: 1, ig_user_id: 'x' })), /another record/, 'sealed to its own row');
  await assert.rejects(withTenant({ id: w.tenant.id }, () => w.db.query('SELECT key_enc FROM payment_mark_keys')), /permission denied/, 'a business cannot read it');
  await assert.rejects(paymentMarkKey(w.db.platform, createSecrets({})), /DATA_KEY/, 'no key is made without DATA_KEY');

  const shop = (await referrer('Keyed Mark Shop')).tenantId;
  const fingerprint = 'upi-handle@bank';
  assert.equal(await notePaymentMethod(w.db, { tenantId: shop, fingerprint, key }), true);
  const marks = await w.sql('SELECT mark_hash, keyed, old_mark FROM seller_payment_marks WHERE tenant_id = $1', [shop]);
  assert.equal(marks.length, 1, 'only the keyed form is written');
  assert.deepEqual([marks[0].keyed, marks[0].old_mark], [true, null], 'the older form passed in is never kept');
  assert.equal(marks[0].mark_hash, crypto.createHmac('sha256', key).update(fingerprint).digest('hex'));
  assert.notEqual(marks[0].mark_hash, oldFormMark(fingerprint), 'the fixed key in the repository does not make it');
  assert.equal(JSON.stringify(marks).includes(fingerprint), false);
  await assert.rejects(w.sql(`INSERT INTO seller_payment_marks (tenant_id, mark_hash, keyed) VALUES ($1, $2, true)`, [shop, 'not-a-hash']), /check/i);
});

test('R18-MARK: during the transition a mark in the older form still matches: the referral is blocked and the older holder gains the keyed form, from a business transaction too', async () => {
  const key = await paymentMarkKey(w.db.platform, w.ctx.platform.secrets);
  // The referrer paid before migration 1046: its mark is in the older form only.
  const sana = await referrer('Old Form Referrer');
  await w.sql('INSERT INTO seller_payment_marks (tenant_id, mark_hash) VALUES ($1, $2)', [sana.tenantId, oldFormMark('card-old-1')]);
  const alt = (await w.signUp(await w.person(), { name: 'Old Form Alt', referralCode: sana.code })).started.json.tenantId;
  assert.equal((await referralOf(alt)).state, 'pending');
  // The referred business pays with the same card, inside its own fenced transaction as billing does.
  await withTenant({ id: alt }, () => w.db.tx((t) => notePaymentMethod(t, { tenantId: alt, fingerprint: 'card-old-1', key })));
  assert.deepEqual([(await referralOf(alt)).state, (await referralOf(alt)).block_reason], ['blocked', 'same_payment_method']);
  const keyed = crypto.createHmac('sha256', key).update('card-old-1').digest('hex');
  const held = await w.sql('SELECT tenant_id, mark_hash, keyed, old_mark FROM seller_payment_marks WHERE tenant_id = ANY($1::int[]) ORDER BY tenant_id, keyed', [[sana.tenantId, alt]]);
  assert.deepEqual(held.map((r) => [r.tenant_id, r.mark_hash, r.keyed, r.old_mark]), [
    [sana.tenantId, oldFormMark('card-old-1'), false, null], // the older row is left as it was: it can't be worked back
    [sana.tenantId, keyed, true, null],
    [alt, keyed, true, null],
  ]);

  // The other way round: the referred business holds only the older form, and the referrer pays again.
  const ravi = await referrer('Old Form Referrer Two');
  const friend = (await w.signUp(await w.person(), { name: 'Old Form Friend', referralCode: ravi.code })).started.json.tenantId;
  await w.sql('INSERT INTO seller_payment_marks (tenant_id, mark_hash) VALUES ($1, $2)', [friend, oldFormMark('upi-old@bank')]);
  await withTenant({ id: ravi.tenantId }, () => w.db.tx((t) => notePaymentMethod(t, { tenantId: ravi.tenantId, fingerprint: 'upi-old@bank', key })));
  assert.deepEqual([(await referralOf(friend)).state, (await referralOf(friend)).block_reason], ['blocked', 'same_payment_method']);

  // A different method in the older form is not a match.
  const kiran = await referrer('Old Form Other');
  const kiranAlt = (await w.signUp(await w.person(), { name: 'Old Form Other Alt', referralCode: kiran.code })).started.json.tenantId;
  await w.sql('INSERT INTO seller_payment_marks (tenant_id, mark_hash) VALUES ($1, $2)', [kiran.tenantId, oldFormMark('card-old-2')]);
  await notePaymentMethod(w.db, { tenantId: kiranAlt, fingerprint: 'card-old-3', key });
  assert.equal((await referralOf(kiranAlt)).state, 'pending');
  assert.deepEqual(await w.sql('SELECT 1 FROM seller_payment_marks WHERE tenant_id = $1 AND keyed', [kiran.tenantId]), [], 'no keyed form for a method not paid with again');
});

test('R18-MARK: a DATA_KEY rotation re-wraps the mark key and keeps it, so marks made before and after it still match', async () => {
  const before = await paymentMarkKey(w.db.platform, w.ctx.platform.secrets);
  const sana = await referrer('Rotation Referrer');
  await notePaymentMethod(w.db, { tenantId: sana.tenantId, fingerprint: 'card-rot-1', key: before });
  const alt = (await w.signUp(await w.person(), { name: 'Rotation Alt', referralCode: sana.code })).started.json.tenantId;

  // The runbook: a new DATA_KEY, the old one in DATA_KEY_OLD, the re-wrap, then the old key retired.
  const next = crypto.randomBytes(32).toString('base64');
  const both = createSecrets({ dataKey: next, dataKeyOld: w.config.dataKey, secretsFormat: 'v2' });
  const markColumn = SECRET_COLUMNS.filter((c) => c.table === 'payment_mark_keys');
  assert.equal(markColumn.length, 1, 'the mark key is a listed secret column');
  const rewrapAll = async (secrets) => {
    const rotation = createSecretRotation({ db: w.db, platform: { secrets } }, { columns: markColumn });
    for (let i = 0; i < 10 && (await rotation.step()).table; i++);
    assert.deepEqual((await rotation.progress()).columns.map((c) => c.status), ['done']);
    assert.deepEqual((await rotation.retirable()).remaining, [], 'nothing left under the old key');
  };
  await rewrapAll(both);
  const onlyNew = createSecrets({ dataKey: next, secretsFormat: 'v2' });
  const [row] = await w.sql('SELECT key_enc FROM payment_mark_keys');
  assert.equal(describeStored(row.key_enc).keyId, onlyNew.currentKeyId, 'moved to the new master key');
  const after = await paymentMarkKey(w.db.platform, onlyNew);
  assert.deepEqual(after, before, 'the mark key is the same after the rotation');

  await notePaymentMethod(w.db, { tenantId: alt, fingerprint: 'card-rot-1', key: after });
  assert.deepEqual([(await referralOf(alt)).state, (await referralOf(alt)).block_reason], ['blocked', 'same_payment_method']);
  // Put the world's own key back for the tests after this one.
  await rewrapAll(createSecrets({ dataKey: w.config.dataKey, dataKeyOld: next, secretsFormat: 'v2' }));
  assert.deepEqual(await paymentMarkKey(w.db.platform, w.ctx.platform.secrets), before);
});

test('the referral-link check names the field that carries the link, reads http and the sign-up site too, and passes a seller’s own links', async () => {
  const code = (await w.sql('SELECT code FROM seller_referral_codes LIMIT 1'))[0].code;
  const config = { platformDomain: 'bhava.test', platformSiteUrl: 'https://www.bhava-site.example/join' };
  const ctx = { db: w.db, config };
  const refusal = async (automation) => {
    try {
      await referralLinkHook({ variants: [], ...automation }, ctx);
    } catch (err) {
      return [err.code, err.reason, err.message, err.fields];
    }
    return null;
  };
  const message = 'Messages can’t carry a link to the platform or a referral link.';
  const own = 'https://shop.example/p';
  for (const [field, automation] of [
    ['linkUrl', { linkUrl: `http://partner.example/join?ref=${code}` }],
    ['linkMessage', { linkUrl: own, linkMessage: 'Sign up at http://app.bhava.test/signup today' }],
    ['followupText', { linkUrl: own, followupText: 'Our console: https://admin.bhava.test/' }],
    ['variants.1.body', { linkUrl: own, variants: [{ body: 'Hi' }, { body: 'Start yours: https://WWW.bhava-site.example/join' }] }],
    ['variants.0.fallbackText', { linkUrl: own, variants: [{ body: 'Hi', fallbackText: `Tap https://partner.example/?ref=${code.toUpperCase()}` }] }],
  ]) assert.deepEqual(await refusal(automation), ['validation_failed', 'content.bhava_promo', message, { [field]: message }], field);

  // A seller's own links, a ref that is no business's code and a link that can't be read pass.
  const ok = { linkUrl: `${own}?ref=zz9zz9zz9`, linkMessage: 'See https://[broken and http://shop.example/a', followupText: '', variants: [{ body: 'Hi', fallbackText: own }] };
  assert.equal(await refusal(ok), null);
  // An unreadable link before a platform one still finds the platform one.
  assert.equal(await platformLinkIn(['https://%zz', 'fine', 'go https://[x then https://app.bhava.test/'], { config, knownCode: async () => false }), 2);
  // No platform address configured: nothing to compare with, and nothing breaks.
  assert.equal(await platformLinkIn([own], { config: {}, knownCode: async () => false }), -1);
});

test('a platform host is the same host written with its trailing dot, in any case or with a port; a look-alike host is not', async () => {
  const config = { platformDomain: 'bhava.test', platformSiteUrl: 'https://www.bhava-site.example/join' };
  const knownCode = async () => false;
  for (const link of [
    'https://app.bhava.test./signup',
    'https://APP.Bhava.Test./signup',
    'http://app.bhava.test.:8443/signup',
    'https://admin.bhava.test./console',
    'https://www.bhava-site.example./join',
  ]) assert.equal(await platformLinkIn(['fine', `Join at ${link}`], { config, knownCode }), 1, link);
  // A configured host written with a trailing dot, upper case or a port is the same host.
  assert.equal(await platformLinkIn(['https://app.bhava.test/signup'], { config: { platformAppHost: 'App.Bhava.Test.' }, knownCode }), 0);
  assert.equal(await platformLinkIn(['https://admin.bhava.test./'], { config: { platformHost: 'admin.bhava.test:8443' }, knownCode }), 0);
  // Hosts that only start or end like a platform host, and a seller's own host with a trailing dot, pass.
  for (const link of ['https://app.bhava.test.evil.example/signup', 'https://evilapp.bhava.test/signup', 'https://shop.example./p', 'https://app.bhava.testx/'])
    assert.equal(await platformLinkIn([link], { config, knownCode }), -1, link);
});

test('a business’s code is read, not rewritten; when none can be made after five draws the read fails instead of looping', async () => {
  // A stand-in database: `reads` answers each SELECT in turn (null: no code yet); every statement is noted.
  const fake = (reads) => {
    const calls = [];
    const db = {
      async query(sql) {
        const verb = sql.trim().split(/\s+/)[0];
        calls.push(verb);
        if (verb !== 'SELECT') return [];
        const have = reads.length > 1 ? reads.shift() : reads[0];
        return have ? [{ code: have }] : [];
      },
    };
    return { db, calls, code: () => withTenant({ id: 1 }, () => referralCodesRepo(db).code()) };
  };
  const kept = fake(['k7m2p9xw']);
  assert.equal(await kept.code(), 'k7m2p9xw');
  assert.deepEqual(kept.calls, ['SELECT'], 'reading a code wrote one');

  // Every draw taken by another business: five tries, then a plain failure, never an endless loop or an empty code.
  const stuck = fake([null]);
  await assert.rejects(stuck.code(), /no referral code could be made/);
  assert.equal(stuck.calls.filter((c) => c === 'INSERT').length, 5);

  // A code written by another reader just after the fifth draw is still this business's code.
  const late = fake([null, null, null, null, null, 'late2345']);
  assert.equal(await late.code(), 'late2345');
  assert.equal(late.calls.filter((c) => c === 'INSERT').length, 5);
});
