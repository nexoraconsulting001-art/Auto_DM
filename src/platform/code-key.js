import crypto from 'node:crypto';
import { cachedStoredKey } from './stored-keys.js';

/**
 * The code key (R18-KEYS3, migration 1052): what long-lived codes and links are keyed with, so a SESSION_SECRET change
 * leaves them working. Platform recovery codes (platform-console/signin.js), a shopper app's store-review code
 * (app-config, app-api) and lead opt-out links (leads) are made with it. 32 random bytes, made once and kept in code_keys
 * encrypted with the secrets envelope (src/platform/stored-keys.js), so a DATA_KEY rotation re-wraps it and it never
 * changes. Needs DATA_KEY: without it nothing can be stored, and callers keep the older SESSION_SECRET form.
 *
 * Values made before it stay in their older form, keyed with SESSION_SECRET, and are still checked that way (only where a
 * code is verified) until they are made again; that form ends when SESSION_SECRET changes
 * (deploy/prod/runbooks/rotate-session-secret.md).
 *
 *   codeKey({ db, secrets })      -> Promise<Buffer>, read once per secrets store and database handle
 *   codeSecret({ db, secrets })   -> Promise<string>, the key as the text the HMAC helpers take, or null without DATA_KEY
 */
export const codeKey = ({ db, secrets }) => cachedStoredKey(db?.platform ?? db, secrets, { table: 'code_keys', name: 'code key', seed: () => crypto.randomBytes(32) });

export async function codeSecret({ db, secrets }) {
  if (!secrets?.configured) return null;
  return (await codeKey({ db, secrets })).toString('base64');
}
