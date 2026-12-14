/**
 * The Platform Console's view of a business (PRD 5.5, 5.8): the list row (platform.businesses) and the business page
 * (platform.business, and the answer of pause, resume and Meta access). Through db.platform, since this is about no single
 * business's own session. What a business is, never who is in it: id, slug, name, plan, status, when it was made, whether its
 * sign-up is held, its website and legal name, its sending state and a few counts. No owner, staff or shopper details.
 */
export const SUMMARY_COLUMNS = 'id, slug, name, status, plan, created_at, signup_held';

export const toSummary = (t) => ({ id: t.id, slug: t.slug, name: t.name, status: t.status, plan: t.plan, createdAt: t.created_at, held: Boolean(t.signup_held) });

/** Newest first, a page at a time; the cursor is the last id seen. */
export async function listBusinesses(db, { cursor = null, limit }) {
  const rows = await db.platform.query(
    `SELECT ${SUMMARY_COLUMNS} FROM tenants WHERE ($1::bigint IS NULL OR id < $1::bigint) ORDER BY id DESC LIMIT $2`,
    [cursor, limit + 1],
  );
  const items = rows.slice(0, limit).map(toSummary);
  return { items, nextCursor: rows.length > limit ? String(items.at(-1).id) : null };
}

/** The business page, or null when there is no such business. */
export async function businessDetail(db, id) {
  const [t] = await db.platform.query(`SELECT ${SUMMARY_COLUMNS}, website, legal_name FROM tenants WHERE id = $1`, [id]);
  if (!t) return null;
  const [[s], [a], [b], [counts]] = await Promise.all([
    db.platform.query('SELECT paused, paused_by, access_level, score FROM compliance_settings WHERE tenant_id = $1', [id]),
    db.platform.query(`SELECT 1 FROM ig_accounts WHERE tenant_id = $1 AND status <> 'active' LIMIT 1`, [id]),
    db.platform.query(`SELECT state FROM breakers WHERE tenant_id = $1 AND channel = 'instagram'`, [id]),
    db.platform.query(
      `SELECT (SELECT count(*)::int FROM users WHERE tenant_id = $1 AND role IN ('owner', 'manager', 'staff')) AS team,
              (SELECT count(*)::int FROM products WHERE tenant_id = $1) AS products,
              (SELECT count(*)::int FROM reels WHERE tenant_id = $1) AS reels,
              (SELECT count(*)::int FROM automations WHERE tenant_id = $1 AND state <> 'archived') AS automations`,
      [id],
    ),
  ]);
  return {
    ...toSummary(t),
    website: t.website,
    legalName: t.legal_name,
    paused: Boolean(s?.paused),
    pausedBy: s?.paused_by ?? null,
    accessLevel: s?.access_level ?? 'standard',
    reconnectNeeded: Boolean(a),
    breaker: b?.state ?? 'closed',
    score: s?.score == null ? null : Number(s.score),
    counts: { team: counts.team, products: counts.products, reels: counts.reels, automations: counts.automations },
  };
}
