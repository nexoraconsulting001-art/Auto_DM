import crypto from 'node:crypto';
import { log } from '../../platform/log.js';
import { seededHashKey } from '../../platform/stored-keys.js';
import { tenantId, withTenant } from '../../tenancy.js';

/**
 * Who gets the weekly and monthly reports, and one-click unsubscribe (7.9). A person's link carries a token that is worked out from a server key, so
 * every email can carry it again, and only its hash is stored. The token alone finds the person, through db.platform, whatever address it is opened on.
 *
 * The server key is the reports' own stored key (R18-KEYS2; report_token_keys, migration 1051; src/platform/stored-keys.js), kept across DATA_KEY
 * rotations, so a link in an email sent before a rotation still works after the next report is sent. It was made, the first time it was needed, with
 * the key derived from DATA_KEY that made every token until then (olderTokenKey).
 */
const TOKEN_LABEL = 'bhava.report-unsubscribe.v1';

export const hashToken = (token) => crypto.createHash('sha256').update(String(token)).digest('hex');

/** The key the tokens were made with before they had a stored key: derived from DATA_KEY (SESSION_SECRET with no DATA_KEY, a local run). */
const olderTokenKey = (config) => crypto.createHmac('sha256', String(config?.dataKey || config?.sessionSecret || '')).update(TOKEN_LABEL).digest();

/** The report unsubscribe key of an app or worker: () => Promise<Buffer>, read once (src/platform/stored-keys.js). */
export const reportTokenKey = (ctx) => seededHashKey(
  { db: ctx.db, config: ctx.config, secrets: ctx.platform?.secrets },
  { table: 'report_token_keys', name: 'report unsubscribe key', derive: olderTokenKey },
);

export function createPreferences(ctx) {
  const { db, repos } = ctx;
  const tokenKey = reportTokenKey(ctx);

  const tokenFor = async (userId) => crypto.createHmac('sha256', await tokenKey()).update(`${tenantId()}:${userId}`).digest('base64url');

  async function row(userId) {
    const [found] = await db.query('SELECT weekly, monthly FROM report_preferences WHERE tenant_id = $1 AND user_id = $2', [tenantId(), userId]);
    return found ?? { weekly: true, monthly: true };
  }

  /**
   * The person's unsubscribe token, with its hash stored. Called on `runner` (a transaction) right before an email that carries it is written, so the
   * newest email's link always works. The person's choices are kept.
   */
  async function issueToken(runner, userId) {
    const token = await tokenFor(userId);
    await runner.query(
      `INSERT INTO report_preferences (tenant_id, user_id, token_hash) VALUES ($1, $2, $3)
       ON CONFLICT (tenant_id, user_id) DO UPDATE SET token_hash = EXCLUDED.token_hash WHERE report_preferences.token_hash <> EXCLUDED.token_hash`,
      [tenantId(), userId, hashToken(token)],
    );
    return token;
  }

  /**
   * Everyone's choices at once, for a run. A person with no row has both reports on. A run reads this before its transaction, so the token key (a
   * platform read the first time) is taken here too, and issueToken() inside the transaction finds it kept.
   */
  async function all() {
    await tokenKey();
    const rows = await db.query('SELECT user_id, weekly, monthly FROM report_preferences WHERE tenant_id = $1', [tenantId()]);
    return new Map(rows.map((r) => [r.user_id, r]));
  }

  async function view(user) {
    const prefs = await row(user.id);
    return { weekly: prefs.weekly, monthly: prefs.monthly, monthlyAvailable: await repos.entitlements.can('report.monthly') };
  }

  async function update(user, change) {
    const weekly = change.weekly ?? null;
    const monthly = change.monthly ?? null;
    await db.query(
      `INSERT INTO report_preferences (tenant_id, user_id, weekly, monthly, token_hash) VALUES ($1, $2, COALESCE($3, true), COALESCE($4, true), $5)
       ON CONFLICT (tenant_id, user_id) DO UPDATE SET weekly = COALESCE($3, report_preferences.weekly), monthly = COALESCE($4, report_preferences.monthly), updated_at = now()`,
      [tenantId(), user.id, weekly, monthly, hashToken(await tokenFor(user.id))],
    );
    return view(user);
  }

  /**
   * One click from an email. A token nobody holds changes nothing and says only that, so the answer can't be used to learn about people. The token
   * names its own business, so the change is made there, not in the business whose address the link was opened on.
   */
  async function unsubscribe({ token, report }) {
    const [found] = await db.platform.query('SELECT tenant_id, user_id FROM report_preferences WHERE token_hash = $1', [hashToken(token)]);
    if (!found) return { ok: false };
    await withTenant(found.tenant_id, () => db.query(
      `UPDATE report_preferences SET weekly = CASE WHEN $3 IN ('weekly', 'all') THEN false ELSE weekly END,
         monthly = CASE WHEN $3 IN ('monthly', 'all') THEN false ELSE monthly END, updated_at = now()
       WHERE tenant_id = $1 AND user_id = $2`,
      [found.tenant_id, found.user_id, report],
    ));
    log.info('reports.unsubscribed', { tenantId: found.tenant_id, userId: found.user_id, report });
    return { ok: true };
  }

  return { view, update, unsubscribe, issueToken, all };
}
