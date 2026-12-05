import crypto from 'node:crypto';
import { secretBinding } from '../contracts/secrets.js';

/**
 * Dedicated keys kept across DATA_KEY rotations (R18-MARK, R18-KEYS). A keyed hash (a payment-method mark, a shopper's phone
 * hash, a coupon customer key) must be made with the same key for as long as the hashes it made are stored: a hash can't be
 * worked back to its value, so nothing could move it to a new key. Such a key therefore lives in a one-row platform table
 * of its own (`id` = 1, `key_enc`), encrypted with the secrets envelope, sealed to that row and listed in SECRET_COLUMNS: a
 * DATA_KEY rotation re-wraps it with every other stored secret (secrets.rewrap) and the key itself never changes.
 *
 *   storedKey(platformDb, secrets, { table, name, seed })      -> Promise<Buffer>  the key, made with seed() the first time
 *   cachedStoredKey(platformDb, secrets, options)               -> the same, read once per secrets store and database handle
 *   seededHashKey({ db, config, secrets }, { table, name, label }) -> () => Promise<Buffer>  a hash key seeded with the
 *                                                                  DATA_KEY derivation it replaces (below)
 *
 * The tables: payment_mark_keys (referrals, 1046), shopper_hash_keys (shoppers, 1047), coupon_customer_keys (coupons, 1048),
 * report_token_keys (reports, 1051).
 * Platform only: the app role has no grant. Read through `platformDb` (db.platform), never inside a business transaction
 * that holds the only connection (the built-in database): callers take the key before theirs, or get it from the cache.
 */
export const STORED_KEY_BYTES = 32;

const TABLE = /^[a-z][a-z0-9_]*$/;

/**
 * The key in `table`. The first call makes it from seed() (32 bytes; the caller's buffer is copied and the copy zeroed once
 * sealed) and two processes making it at once keep the first. Throws when the secrets store has no DATA_KEY: a key is
 * never kept where anyone could read it.
 *
 * One statement makes it if it is missing and reads it, so nothing else can start between the two (with the built-in
 * database, a transaction started in between would hold the only connection). The value offered is sealed each time and
 * dropped when the row is there already. A process that lost the race to make it reads it again.
 *
 * seed() may answer `{ refused: reason }` where the key must not be made now: then an existing key is only read, and a
 * missing one is an error naming the reason.
 */
export async function storedKey(platformDb, secrets, { table, name, seed }) {
  if (!secrets?.configured) throw new Error(`The ${name} needs DATA_KEY`);
  if (!TABLE.test(String(table))) throw new Error('A stored key needs its table');
  // Throws unless table.key_enc is a listed secret column, so a stored key is always one the re-wrap walks.
  const binding = secretBinding(table, 'key_enc', { id: 1 });
  const read = async () => (await platformDb.query(`SELECT key_enc FROM ${table} WHERE id = 1`))[0]?.key_enc;
  const seeded = seed();
  if (seeded?.refused) {
    const stored = await read();
    if (!stored) throw new Error(`The ${name} is not stored yet, and it is not made now: ${seeded.refused}`);
    return opened(secrets, stored, binding, name);
  }
  const fresh = Buffer.from(seeded);
  if (fresh.length !== STORED_KEY_BYTES) throw new Error(`The ${name} must be ${STORED_KEY_BYTES} bytes`);
  const offered = secrets.encrypt(fresh.toString('base64'), binding);
  fresh.fill(0);
  const [found] = await platformDb.query(
    `WITH made AS (INSERT INTO ${table} (id, key_enc) VALUES (1, $1) ON CONFLICT (id) DO NOTHING RETURNING key_enc)
     SELECT key_enc FROM made UNION ALL SELECT key_enc FROM ${table} WHERE id = 1 LIMIT 1`,
    [offered],
  );
  // Another process made it while this statement waited: its row is newer than this statement's view.
  const stored = found?.key_enc ?? (await read());
  if (!stored) throw new Error(`The ${name} could not be stored`);
  return opened(secrets, stored, binding, name);
}

function opened(secrets, stored, binding, name) {
  const key = Buffer.from(secrets.decrypt(stored, binding), 'base64');
  if (key.length !== STORED_KEY_BYTES) throw new Error(`The ${name} is not ${STORED_KEY_BYTES} bytes`);
  return key;
}

// secrets store -> database handle -> table -> Promise<Buffer>. A new secrets store (another DATA_KEY) reads it again.
const cache = new WeakMap();

/** storedKey(), read once per secrets store and database handle. A failed read is not kept: the next call tries again. */
export function cachedStoredKey(platformDb, secrets, options) {
  if (!secrets || typeof secrets !== 'object' || !platformDb || typeof platformDb !== 'object') return storedKey(platformDb, secrets, options);
  let byDb = cache.get(secrets);
  if (!byDb) cache.set(secrets, (byDb = new WeakMap()));
  let byTable = byDb.get(platformDb);
  if (!byTable) byDb.set(platformDb, (byTable = new Map()));
  let found = byTable.get(options.table);
  if (!found) {
    found = storedKey(platformDb, secrets, options);
    byTable.set(options.table, found);
    found.catch(() => {
      if (byTable.get(options.table) === found) byTable.delete(options.table);
    });
  }
  return found;
}

const derived = new WeakMap();

/**
 * The key a hash was made with before it had a stored key of its own: sha256(`${label}\n${secret}`), the secret being
 * DATA_KEY, or SESSION_SECRET where there is no DATA_KEY. Kept per config object.
 */
export function derivedHashKey(config = {}, label, name = 'hash key') {
  let byLabel = derived.get(config);
  if (!byLabel) derived.set(config, (byLabel = new Map()));
  let key = byLabel.get(label);
  if (!key) {
    const secret = config.dataKey || config.sessionSecret;
    if (!secret) throw new Error(`The ${name} needs DATA_KEY or SESSION_SECRET`);
    key = crypto.createHash('sha256').update(`${label}\n${secret}`).digest();
    byLabel.set(label, key);
  }
  return key;
}

/**
 * A hash key kept across DATA_KEY rotations, for hashes that were made with a key derived from DATA_KEY until now
 * (derivedHashKey with `label`). The first time it is needed it is stored with exactly that derived key, so every hash
 * already stored keeps matching and nothing is hashed again; from then on it is the stored key, whatever DATA_KEY becomes.
 * A rotation is therefore safe once the key has been stored (deploy/prod/runbooks/rotate-master-key.md).
 *
 * It is never made while DATA_KEY_OLD holds a key: in the middle of a rotation the hashes already stored may have been
 * made with the old key rather than this one, so a missing key is then an error (the runbook's step 0 stores it first)
 * instead of a key that would leave them unmatched.
 *
 * `derive(config)`, where given, is that older derivation when it was not derivedHashKey's form (the report unsubscribe
 * key, R18-KEYS2): it must be a one-way function of DATA_KEY, never DATA_KEY or SESSION_SECRET themselves, which are not
 * stored.
 *
 * `db` is the app's database handle (its db.platform is used), `secrets` the platform's secrets store, `config` the app's
 * config. With no DATA_KEY at all (a local run) nothing can be stored and the key stays derived from SESSION_SECRET, as
 * before. A DATA_KEY with no secrets store to keep the key with is refused rather than hashed with a key that would not
 * survive a rotation.
 */
export function seededHashKey({ db, config = {}, secrets }, { table, name, label, derive = null }) {
  const platformDb = db?.platform ?? db;
  const older = () => (derive ? derive(config) : derivedHashKey(config, label, name));
  return async () => {
    if (!config.dataKey && !secrets?.configured) return older();
    if (!config.dataKey) throw new Error(`The ${name} is seeded from DATA_KEY, which is not in this config`);
    const rotating = String(config.dataKeyOld ?? '').split(',').some((k) => k.trim());
    const seed = () => (rotating ? { refused: 'DATA_KEY_OLD is set (see rotate-master-key.md, step 0)' } : older());
    return cachedStoredKey(platformDb, secrets, { table, name, seed });
  };
}
