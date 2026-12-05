import crypto from 'node:crypto';
import { ApiError } from '../../contracts/api/index.js';
import { REFERRAL_CODE, REFERRAL_PARAM } from '../../contracts/billing.js';
import { platformAppHostOf, platformSiteUrlOf } from '../../config.js';
import { localPhone } from '../../contracts/accounts.js';
import { SELLER_ROLES } from '../../contracts/api/access.js';
import { secretBinding } from '../../contracts/secrets.js';
import { log } from '../../platform/log.js';
import { platformHostOf } from '../platform-console/host.js';
import { normalizeHost } from '../../tenancy.js';

const platformOf = (db) => db.platform ?? db;

/** A code as typed or carried by a link: lower case, nothing else. '' when it can't be a code. */
export const normalizeReferralCode = (code) => {
  const value = String(code ?? '').trim().toLowerCase();
  return REFERRAL_CODE.test(value) ? value : '';
};

/**
 * Writes the referral when a referred account signs up (PRD 5.20), inside the sign-up's own transaction `t` (on the
 * platform path). tenant_id is the referrer; referred_tenant_id is unique, so an account is referred once and a second
 * code changes nothing. A code of the business itself is ignored. The same person, or a verified phone of theirs on one
 * of the referrer's seller accounts, makes it a blocked row (same_phone): it is kept for the console and never credited.
 * The same Instagram account and the same payment method are blocked by the database when they appear (migration 741).
 * Returns { referrerId, state } or null when there is no referral.
 */
export async function recordReferral(t, { code, referredTenantId, personId }) {
  const clean = normalizeReferralCode(code);
  if (!clean) return null;
  const [owner] = await t.query('SELECT tenant_id FROM seller_referral_codes WHERE code = $1', [clean]);
  if (!owner || Number(owner.tenant_id) === Number(referredTenantId)) return null;
  const referrerId = Number(owner.tenant_id);
  const phones = (await t.query(`SELECT subject FROM person_identities WHERE person_id = $1 AND kind = 'phone'`, [personId])).map((r) => r.subject);
  const numbers = phones.flatMap((p) => [p, localPhone(p)]).filter(Boolean);
  const [same] = await t.query(
    `SELECT 1 FROM users WHERE tenant_id = $1 AND role = ANY($2) AND (person_id = $3 OR phone = ANY($4::text[])) LIMIT 1`,
    [referrerId, SELLER_ROLES, personId, numbers],
  );
  const state = same ? 'blocked' : 'pending';
  const [row] = await t.query(
    `INSERT INTO seller_referrals (tenant_id, referred_tenant_id, state, block_reason) VALUES ($1, $2, $3, $4)
     ON CONFLICT (referred_tenant_id) DO NOTHING RETURNING id`,
    [referrerId, referredTenantId, state, same ? 'same_phone' : ''],
  );
  if (!row) return null;
  log.info('referrals.recorded', { referrerId, referredTenantId: Number(referredTenantId), state });
  return { referrerId, state };
}

export const MARK_KEY_BYTES = 32;
const MARK_KEY_BINDING = secretBinding('payment_mark_keys', 'key_enc', { id: 1 });

/**
 * The key payment-method marks are made with (R18-MARK, migration 1046): 32 random bytes, made once and stored in
 * payment_mark_keys encrypted with the secrets envelope, sealed to that row. A DATA_KEY rotation re-wraps it like every
 * other stored secret (secrets.rewrap), so the key, and with it every mark, stays the same across rotations. Read through
 * `platformDb` (db.platform), before the caller's own transaction. Two processes making it at once keep the first.
 * Throws when the secrets store has no DATA_KEY: a mark is never made with a key anyone could know.
 */
export async function paymentMarkKey(platformDb, secrets) {
  if (!secrets?.configured) throw new Error('Payment-method marks need DATA_KEY');
  const read = async () => (await platformDb.query('SELECT key_enc FROM payment_mark_keys WHERE id = 1'))[0]?.key_enc ?? null;
  let stored = await read();
  if (!stored) {
    const fresh = crypto.randomBytes(MARK_KEY_BYTES);
    const sealed = secrets.encrypt(fresh.toString('base64'), MARK_KEY_BINDING);
    fresh.fill(0);
    await platformDb.query('INSERT INTO payment_mark_keys (id, key_enc) VALUES (1, $1) ON CONFLICT (id) DO NOTHING', [sealed]);
    stored = await read();
  }
  const key = Buffer.from(secrets.decrypt(stored, MARK_KEY_BINDING), 'base64');
  if (key.length !== MARK_KEY_BYTES) throw new Error('The payment-mark key is not 32 bytes');
  return key;
}

/** The fixed key marks were made with before migration 1046. Only read, to match those older marks (notePaymentMethod). */
const OLD_MARK_KEY = 'bhava-payment-marks';
const markOf = (key, value) => crypto.createHmac('sha256', key).update(value).digest('hex');

/**
 * Records a payment method a business has paid with, for the self-referral block (REFERRAL_BLOCKS same_payment_method).
 * `fingerprint` is whatever stable id the billing provider gives the method (a card id, a UPI handle); only its keyed
 * hash is stored, made with `key` (paymentMarkKey(); required). The database then blocks any pending referral between two
 * businesses that share one (migration 741). Call it before the paid plan's plan_changes row, so a shared method is
 * caught before the credit.
 *
 * Transition (R18-MARK, provisional): marks written before migration 1046 used a fixed key. The mark is written in the
 * keyed form only, with its older form passed alongside: the database gives every other business holding the older form
 * the keyed form too (migration 1046's trigger, which never keeps the older form), so both forms are matched while the
 * raw value is at hand. An older mark can't be worked back to its payment method, so one is upgraded only when that
 * method is paid with again.
 */
export async function notePaymentMethod(db, { tenantId, fingerprint, key }) {
  const value = String(fingerprint ?? '').trim();
  if (!value) return false;
  if (!key || !key.length) throw new Error('A payment-method mark needs the mark key (paymentMarkKey)');
  await platformOf(db).query(
    'INSERT INTO seller_payment_marks (tenant_id, mark_hash, keyed, old_mark) VALUES ($1, $2, true, $3) ON CONFLICT DO NOTHING',
    [Number(tenantId), markOf(key, value), markOf(OLD_MARK_KEY, value)],
  );
  return true;
}

const URLS = /\bhttps?:\/\/[^\s<>"'()]+/gi;

/**
 * Bhava's own addresses: the sign-up page's host, the sign-in host and the Platform Console's. A seller's own store address is not one.
 * Each is in normalizeHost's form (lower case, no port, no trailing dot), as every host is compared in the app.
 */
export function platformHosts(config = {}) {
  const hosts = new Set();
  const site = platformSiteUrlOf(config);
  for (const value of [platformAppHostOf(config), platformHostOf(config), site ? new URL(site).hostname : '']) {
    const host = normalizeHost(value);
    if (host) hosts.add(host);
  }
  return hosts;
}

/**
 * Whether any of `texts` carries a link to Bhava's own pages or a seller referral link (PRD 4.10, 5.20: no DM on any
 * plan carries the platform's link or a referral link). `knownCode(code)` says whether a `ref` value is a real code.
 * Returns the first offending text's index, or -1.
 */
export async function platformLinkIn(texts, { config, knownCode }) {
  const hosts = platformHosts(config);
  for (const [index, text] of texts.entries()) {
    for (const raw of String(text ?? '').match(URLS) ?? []) {
      let url;
      try {
        url = new URL(raw);
      } catch {
        continue;
      }
      // A link's host counts in the same form, so `app.<host>.` (the fully-qualified spelling, trailing dot) is the same host.
      if (hosts.has(normalizeHost(url.hostname))) return index;
      const ref = normalizeReferralCode(url.searchParams.get(REFERRAL_PARAM));
      if (ref && (await knownCode(ref))) return index;
    }
  }
  return -1;
}

/**
 * Called by automations.setState before an automation goes to Test or Live: its link and every message it sends are
 * checked for a link to Bhava or a referral link, which no DM may carry on any plan.
 */
export async function referralLinkHook(automation, ctx) {
  const fields = [
    ['linkUrl', automation.linkUrl],
    ['linkMessage', automation.linkMessage],
    ['followupText', automation.followupText],
    ...(automation.variants ?? []).flatMap((v, i) => [[`variants.${i}.body`, v.body], [`variants.${i}.fallbackText`, v.fallbackText]]),
  ];
  const db = platformOf(ctx.db);
  const knownCode = async (code) => (await db.query('SELECT 1 FROM seller_referral_codes WHERE code = $1', [code])).length > 0;
  const index = await platformLinkIn(fields.map(([, text]) => text), { config: ctx.config ?? {}, knownCode });
  if (index < 0) return;
  const message = 'Messages can’t carry a link to the platform or a referral link.';
  throw new ApiError('validation_failed', message, { fields: { [fields[index][0]]: message }, reason: 'content.bhava_promo' });
}
