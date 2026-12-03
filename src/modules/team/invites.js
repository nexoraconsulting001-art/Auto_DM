import { localPhone, subjectHash, tokenHash } from '../../contracts/accounts.js';
import { SELLER_ROLES } from '../../contracts/api/access.js';
import { ApiError } from '../../contracts/api/index.js';
import { log } from '../../platform/log.js';
import { withTenant } from '../../tenancy.js';
import { writeAudit } from '../audit/index.js';

const NO_PASSWORD = null; // no password: NULL (migration 976), as accounts/shared.js NO_PASSWORD
const placeholderPhone = (personId) => `person:${Number(personId)}`;
const NO_SEAT = 'This business has no free team seat right now. Ask the owner to free one, then accept again.';
/** The database's refusal of a seat past the plan's (migration 1016). */
const isNoSeat = (err) => err?.code === '23514' && /plan.limit_reached/.test(String(err?.message ?? '')) && String(err?.detail ?? '') === 'staff.seats';

/**
 * Taking up an invitation (PRD 5.11) is an act of the invitee: auth.acceptInvite calls this with the code the owner was
 * given by team.invite and passed on, for the person signed in. It joins only when the code is an open invitation's AND
 * the invitation's contact hashes to one of the numbers or emails this person has verified: the code alone is the
 * owner's, and a verified identity alone is not consent. Nothing joins at sign-in, so a business that types someone's
 * number learns nothing about them (not their name, not that they use Bhava) unless they accept.
 *
 * In a business where the person already has an account on the team, the invitation is simply marked taken; their role
 * stays what it is (team.update changes roles). A row there with the same verified number that is a shopper's, or an
 * account removed earlier, becomes the team account with the invitation's role, and every session it had ends first:
 * a session opened as a shopper never turns into a team member's.
 *
 * The invitation's seat becomes the account's: it is marked taken before the account is written, so the two are never
 * counted at once. When the business has no seat for it (its seats went down since the invitation), nothing changes,
 * the invitation stays open and the answer is a conflict.
 *
 * Returns { tenantId, userId }, or null when the code is unknown, used, revoked, expired or for someone else (one answer
 * for all of them, so the code says nothing about whom it was for).
 */
export async function acceptInvite({ db, config }, { personId, code, name = '', phones = [], emails = [] }) {
  const platform = db.platform ?? db;
  const contacts = [
    ...phones.map((p) => ['phone', subjectHash(config.sessionSecret, 'phone', p)]),
    ...emails.filter(Boolean).map((e) => ['email', subjectHash(config.sessionSecret, 'email', String(e).toLowerCase())]),
  ];
  if (!contacts.length || !personId || typeof code !== 'string' || !code) return null;
  const [invite] = await platform.query(
    `SELECT i.id, i.tenant_id FROM team_invites i JOIN unnest($1::text[], $2::text[]) AS c(kind, hash) ON c.kind = i.contact_kind AND c.hash = i.contact_hash
     WHERE i.token_hash = $3 AND i.accepted_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > now()
     LIMIT 1`,
    [contacts.map((c) => c[0]), contacts.map((c) => c[1]), tokenHash(code)],
  );
  if (!invite) return null;
  const userId = await withTenant(invite.tenant_id, () => acceptOne(db, { inviteId: invite.id, tenantId: invite.tenant_id, personId, name, phones }));
  return userId ? { tenantId: invite.tenant_id, userId } : null;
}

async function acceptOne(db, args) {
  try {
    return await acceptIn(db, args);
  } catch (err) {
    if (isNoSeat(err)) throw new ApiError('conflict', NO_SEAT);
    throw err;
  }
}

async function acceptIn(db, { inviteId, tenantId, personId, name, phones }) {
  return db.tx(async (t) => {
    const [invite] = await t.query(
      `SELECT id, contact_kind, role, permissions FROM team_invites
       WHERE tenant_id = $1 AND id = $2 AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > now() FOR UPDATE`,
      [tenantId, inviteId],
    );
    if (!invite) return null;
    // Taken first: its seat passes to the account written below (team_seat_taken, migration 1016).
    await t.query('UPDATE team_invites SET accepted_at = now() WHERE tenant_id = $1 AND id = $2', [tenantId, invite.id]);
    const candidates = phones.map((p) => localPhone(p) ?? p);
    let [account] = await t.query(
      'SELECT id, role, removed_at FROM users WHERE tenant_id = $1 AND person_id = $2 ORDER BY removed_at NULLS FIRST, id LIMIT 1 FOR UPDATE',
      [tenantId, personId],
    );
    if (!account && candidates.length) {
      [account] = await t.query(
        'SELECT id, role, removed_at FROM users WHERE tenant_id = $1 AND phone = ANY($2) AND (person_id IS NULL OR person_id = $3) ORDER BY id LIMIT 1 FOR UPDATE',
        [tenantId, candidates, personId],
      );
    }
    let userId;
    if (account && account.removed_at === null && SELLER_ROLES.includes(account.role)) {
      await t.query('UPDATE users SET person_id = $3 WHERE tenant_id = $1 AND id = $2', [tenantId, account.id, personId]);
      userId = account.id;
    } else if (account) {
      await t.query(
        'UPDATE users SET role = $3, permissions = $4, removed_at = NULL, person_id = $5 WHERE tenant_id = $1 AND id = $2',
        [tenantId, account.id, invite.role, invite.role === 'staff' ? invite.permissions : [], personId],
      );
      await t.query('UPDATE sessions SET revoked_at = now() WHERE tenant_id = $1 AND user_id = $2 AND revoked_at IS NULL', [tenantId, account.id]);
      userId = account.id;
    } else {
      const taken = new Set((await t.query('SELECT phone FROM users WHERE tenant_id = $1 AND phone = ANY($2)', [tenantId, candidates])).map((r) => r.phone));
      const phone = candidates.find((c) => !taken.has(c)) ?? placeholderPhone(personId);
      const [row] = await t.query(
        `INSERT INTO users (tenant_id, name, phone, email, password_hash, role, permissions, person_id) VALUES ($1, $2, $3, '', $4, $5, $6, $7) RETURNING id`,
        [tenantId, String(name || 'Team member').slice(0, 80), phone, NO_PASSWORD, invite.role, invite.role === 'staff' ? invite.permissions : [], personId],
      );
      userId = row.id;
    }
    await t.query('UPDATE team_invites SET accepted_user_id = $3 WHERE tenant_id = $1 AND id = $2', [tenantId, invite.id, userId]);
    await writeAudit(t, { actor: `user:${userId}`, action: 'team.invite_accepted', target: `invite:${invite.id}`, details: { inviteId: invite.id, userId, role: invite.role, contactKind: invite.contact_kind } });
    log.info('team.invite_accepted', { inviteId: invite.id, userId });
    return userId;
  });
}

/**
 * The business switcher's pairs (memberships) between every two seller accounts of one person, written on the
 * platform path because a pair spans two businesses. Only accounts the person has proved are theirs carry person_id.
 */
export async function linkMemberships(db, personId) {
  if (!personId) return;
  await (db.platform ?? db).query(
    `INSERT INTO memberships (tenant_id, user_id, member_tenant_id, member_user_id)
     SELECT a.tenant_id, a.id, b.tenant_id, b.id
     FROM users a JOIN users b ON b.person_id = a.person_id AND b.tenant_id <> a.tenant_id
     WHERE a.person_id = $1 AND a.role = ANY($2) AND b.role = ANY($2) AND a.removed_at IS NULL AND b.removed_at IS NULL
     ON CONFLICT DO NOTHING`,
    [personId, SELLER_ROLES],
  );
}
