import { toE164 } from '../../contracts/accounts.js';
import { ApiError } from '../../contracts/api/index.js';
import { log, reportError } from '../../platform/log.js';
import { currentTenant } from '../../tenancy.js';
import { toCsv } from '../reports/table.js';

/**
 * The Instagram beta step (BETA-STEP, 2026-12-14). While Meta's App Review is pending, only accounts added as testers of
 * Bhava's Meta app can connect. So while signup_settings.instagram_beta is on, a business with no Instagram connected is
 * asked to join the beta first: its Instagram username, an optional phone or WhatsApp number, and, as a separate choice
 * never ticked for the person, whether they want early-access and offer messages. Bhava's team adds the account as a
 * tester in Meta by hand and marks it here; the person is emailed when Bhava's email is set up, and otherwise the mark is
 * only recorded. Turning the setting off changes nothing else: Connect Instagram works for everyone, as before.
 *
 * A request is one row per business (migration 1060), written on the platform path. "Connected" is never stored: it is
 * read from the business's Instagram account each time.
 */

/** "Connected" when the business has a working Instagram account (the same test the sign-up uses). */
const CONNECTED = `EXISTS (SELECT 1 FROM ig_accounts a WHERE a.tenant_id = r.tenant_id AND a.access_token_enc <> '' AND a.status = 'active')`;

const LIST_SELECT = `
  SELECT r.*, t.name AS business, coalesce(p.name, '') AS person_name,
         coalesce((SELECT i.email FROM person_identities i WHERE i.person_id = r.person_id AND i.email <> '' ORDER BY i.verified_at, i.id LIMIT 1), '') AS email,
         ${CONNECTED} AS connected
  FROM instagram_beta_requests r
  JOIN tenants t ON t.id = r.tenant_id
  LEFT JOIN people p ON p.id = r.person_id AND p.deleted_at IS NULL`;

const statusOf = (row) => (row.connected ? 'connected' : row.status);
const STATUS_WHERE = {
  connected: CONNECTED,
  tester_added: `r.status = 'tester_added' AND NOT ${CONNECTED}`,
  requested: `r.status = 'requested' AND NOT ${CONNECTED}`,
};

const toConsole = (row) => ({
  id: Number(row.id), tenantId: Number(row.tenant_id), business: row.business ?? '', name: row.person_name ?? '', email: row.email ?? '',
  igUsername: row.ig_username, phone: row.phone, marketingConsent: row.marketing_consent, status: statusOf(row), notified: row.notified,
  testerAddedAt: row.tester_added_at ?? null, createdAt: row.created_at,
});

/** The columns of the CSV export, in order. Every cell goes through the reports module's formula-safe writer. */
export const BETA_CSV_COLUMNS = Object.freeze([
  { key: 'name', label: 'Name' }, { key: 'email', label: 'Email' }, { key: 'business', label: 'Business' },
  { key: 'igUsername', label: 'Instagram username' }, { key: 'phone', label: 'Phone or WhatsApp' },
  { key: 'marketingConsent', label: 'Early access and offers' }, { key: 'createdAt', label: 'Requested' }, { key: 'status', label: 'Status' },
]);

export function betaStore(db) {
  const p = db.platform ?? db;

  return {
    /** This business's request as its own console shows it, or null. */
    async mine(tenantId) {
      const [row] = await p.query(`SELECT r.*, ${CONNECTED} AS connected FROM instagram_beta_requests r WHERE r.tenant_id = $1`, [tenantId]);
      return row ? { igUsername: row.ig_username, phone: row.phone, marketingConsent: row.marketing_consent, status: statusOf(row), createdAt: row.created_at } : null;
    },

    /**
     * Records (or updates) the business's request. Consent is its own value with its own time: ticked now keeps the first
     * time it was given; unticked clears it and, when it had been given, records when it was withdrawn
     * (marketing_consent_withdrawn_at). A request already marked tester_added keeps that status when it is sent again
     * with the same username; a new username starts it again at requested.
     */
    async save(tenantId, personId, { igUsername, phone, marketingConsent }) {
      return p.tx(async (t) => {
        const [row] = await t.query(
          `INSERT INTO instagram_beta_requests (tenant_id, person_id, ig_username, phone, marketing_consent, marketing_consent_at)
           VALUES ($1, $2, $3, $4, $5, CASE WHEN $5 THEN now() END)
           ON CONFLICT (tenant_id) DO UPDATE SET
             person_id = EXCLUDED.person_id, phone = EXCLUDED.phone,
             marketing_consent = EXCLUDED.marketing_consent,
             marketing_consent_at = CASE WHEN EXCLUDED.marketing_consent THEN coalesce(instagram_beta_requests.marketing_consent_at, now()) END,
             marketing_consent_withdrawn_at = CASE WHEN instagram_beta_requests.marketing_consent AND NOT EXCLUDED.marketing_consent THEN now()
               ELSE instagram_beta_requests.marketing_consent_withdrawn_at END,
             status = CASE WHEN instagram_beta_requests.ig_username = EXCLUDED.ig_username THEN instagram_beta_requests.status ELSE 'requested' END,
             tester_added_at = CASE WHEN instagram_beta_requests.ig_username = EXCLUDED.ig_username THEN instagram_beta_requests.tester_added_at END,
             tester_added_by = CASE WHEN instagram_beta_requests.ig_username = EXCLUDED.ig_username THEN instagram_beta_requests.tester_added_by ELSE '' END,
             notified = CASE WHEN instagram_beta_requests.ig_username = EXCLUDED.ig_username THEN instagram_beta_requests.notified ELSE '' END,
             ig_username = EXCLUDED.ig_username, updated_at = now()
           RETURNING id, (xmax = 0) AS created`,
          [tenantId, personId, igUsername, phone, marketingConsent],
        );
        await t.query(
          `INSERT INTO audit_log (tenant_id, actor, action, target, details) VALUES ($1, $2, 'instagram.beta_requested', $3, $4::jsonb)`,
          [tenantId, personId ? `person:${personId}` : 'person:0', `beta_request:${row.id}`, JSON.stringify({ created: row.created, marketingConsent })],
        );
        return Number(row.id);
      });
    },

    async list({ cursor, limit, status }) {
      const after = /^\d{1,18}$/.test(String(cursor ?? '')) ? cursor : null;
      const rows = await p.query(
        `${LIST_SELECT} WHERE ($1::bigint IS NULL OR r.id < $1::bigint) ${status ? `AND ${STATUS_WHERE[status]}` : ''} ORDER BY r.id DESC LIMIT $2`,
        [after, limit + 1],
      );
      const items = rows.slice(0, limit).map(toConsole);
      return { items, nextCursor: rows.length > limit ? String(items.at(-1).id) : null };
    },

    async get(id) {
      const [row] = await p.query(`${LIST_SELECT} WHERE r.id = $1`, [Number(id)]);
      return row ? toConsole(row) : null;
    },

    /** Every request, newest first, as a CSV whose cells cannot run as a spreadsheet formula. The export is audited. */
    async file({ status }, actor) {
      const rows = (await p.query(`${LIST_SELECT} ${status ? `WHERE ${STATUS_WHERE[status]}` : ''} ORDER BY r.id DESC`)).map(toConsole);
      const table = { columns: BETA_CSV_COLUMNS, rows: rows.map((r) => ({ ...r, createdAt: new Date(r.createdAt).toISOString() })) };
      await p.query(`INSERT INTO audit_log (tenant_id, actor, action, target, details) VALUES (NULL, $1, 'signup.beta_exported', 'signup', $2::jsonb)`, [actor, JSON.stringify({ rows: rows.length, status: status ?? null })]);
      return { fileName: `beta-requests-${new Date().toISOString().slice(0, 10)}.csv`, csv: toCsv(table).toString('utf8') };
    },

    /**
     * Marks the request tester_added (once; again keeps the first time), audited with the reason. `unnotified` when the
     * owner is still to be told: never tried, or the last try failed (the console's Send again is this same mark).
     */
    async markTesterAdded(id, { actor, reason }) {
      return p.tx(async (t) => {
        const [row] = await t.query(
          `UPDATE instagram_beta_requests SET status = 'tester_added', tester_added_at = coalesce(tester_added_at, now()),
             tester_added_by = CASE WHEN tester_added_at IS NULL THEN $2 ELSE tester_added_by END, updated_at = now()
           WHERE id = $1 RETURNING id, tenant_id, (notified IN ('', 'failed')) AS unnotified`,
          [Number(id), actor],
        );
        if (!row) return null;
        await t.query(`INSERT INTO audit_log (tenant_id, actor, action, target, details) VALUES ($1, $2, 'signup.beta_tester_added', $3, $4::jsonb)`, [row.tenant_id, actor, `beta_request:${row.id}`, JSON.stringify({ reason })]);
        return { id: Number(row.id), tenantId: Number(row.tenant_id), unnotified: row.unnotified };
      });
    },

    async setNotified(id, notified) {
      await p.query('UPDATE instagram_beta_requests SET notified = $2, updated_at = now() WHERE id = $1', [Number(id), notified]);
    },

    async setBeta(on, { actor, reason }) {
      await p.tx(async (t) => {
        await t.query('UPDATE signup_settings SET instagram_beta = $1, updated_at = now()', [on]);
        await t.query(`INSERT INTO audit_log (tenant_id, actor, action, target, details) VALUES (NULL, $1, 'signup.instagram_beta_set', 'signup', $2::jsonb)`, [actor, JSON.stringify({ on, reason })]);
      });
    },
  };
}

/**
 * Tells the business's owner that their account was added (the beta.tester_added kind, by email and in-app), through the
 * notifications service, the one path to Bhava's own email sender. Only when that email is set up; otherwise the mark is
 * only recorded. What happened is kept on the request (`notified`): a failure after the mark was saved is 'failed', never
 * lost, and the mark still stands; marking again (Send again) tries once more.
 */
async function notifyTesterAdded(ctx, store, { id, tenantId }) {
  if (!ctx.notify?.channels?.().email) return store.setNotified(id, 'not_configured');
  try {
    await ctx.notify.emit({ event: 'beta.tester_added', tenantId, audience: 'owner', key: `beta:${id}`, data: { requestId: id }, link: '/connect', channels: ['email', 'inapp'] });
  } catch (err) {
    reportError(err, { msg: 'signup.beta_notify_failed', requestId: id });
    return store.setNotified(id, 'failed');
  }
  return store.setNotified(id, 'queued');
}

/** The business's two routes: what the connect step shows, and joining. Answered by the signup module. */
export function betaApi(ctx, { settings }) {
  let store;
  const s = () => (store ??= betaStore(ctx.db));
  const tenantId = () => Number(currentTenant()?.id);
  const state = async () => ({ on: (await settings()).instagramBeta, request: await s().mine(tenantId()) });
  return {
    'instagramBeta.get': () => state(),
    async 'instagramBeta.join'({ body, user }) {
      if (!(await settings()).instagramBeta) throw new ApiError('conflict', 'The beta is over: connect Instagram directly.', { reason: 'instagram.beta_off' });
      let phone = '';
      if (body.phone) {
        phone = toE164(body.phone);
        if (!phone) throw new ApiError('validation_failed', 'Enter a mobile number, with the country code if it is not Indian.', { fields: { phone: 'Enter a mobile number, with the country code if it is not Indian.' } });
      }
      const personId = Number(user?.person_id) > 0 ? Number(user.person_id) : null;
      const id = await s().save(tenantId(), personId, { igUsername: body.igUsername, phone, marketingConsent: body.marketingConsent === true });
      log.info('signup.beta_requested', { requestId: id, tenantId: tenantId(), marketingConsent: body.marketingConsent === true });
      return state();
    },
  };
}

/** The Platform Console's beta routes, mounted by console.js. */
export function betaConsole(ctx) {
  let store;
  const s = () => (store ??= betaStore(ctx.db));
  return {
    list: (query) => s().list(query),
    file: (query, actor) => s().file(query, actor),
    setBeta: (on, who) => s().setBeta(on, who),
    async markTesterAdded(id, { actor, reason }) {
      const marked = await s().markTesterAdded(id, { actor, reason });
      if (!marked) return null;
      if (marked.unnotified) await notifyTesterAdded(ctx, s(), { id: marked.id, tenantId: marked.tenantId });
      return s().get(marked.id);
    },
  };
}
