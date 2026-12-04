import { INVITE_DAYS, newToken, subjectHash, toE164, tokenHash } from '../../contracts/accounts.js';
import { ApiError, SELLER_ROLES } from '../../contracts/api/index.js';
import { log } from '../../platform/log.js';
import { tenantId } from '../../tenancy.js';
import { writeAudit } from '../audit/index.js';
import { pageOfFetched, readCursor, isRowId } from '../admin-api/paging.js';
import { maskedAccountPhone } from '../accounts/shared.js';
import { revokeFamilies } from '../accounts/tokens.js';

export { acceptInvite, linkMemberships } from './invites.js';

const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,63}$/;
const LAST_OWNER = 'A business needs at least one owner. Make someone else an owner first.';
const CONTACT_LABEL = { phone: 'Phone number', email: 'Email address' };

/** The contact an invitation is for, as { kind, subject }: a number in E.164, or an email in lower case. */
function readContact(value) {
  const raw = String(value ?? '').trim();
  const phone = toE164(raw);
  if (phone) return { kind: 'phone', subject: phone };
  const email = raw.toLowerCase();
  if (EMAIL.test(email)) return { kind: 'email', subject: email };
  throw new ApiError('validation_failed', 'Enter a phone number or an email', { fields: { contact: 'Enter a phone number or an email' } });
}

const unique = (list) => [...new Set(list ?? [])];

const member = (row, me) => ({
  id: row.id,
  name: row.name,
  phone: maskedAccountPhone(row.phone),
  role: row.role,
  permissions: row.role === 'staff' ? row.permissions ?? [] : [],
  you: row.id === me.id,
  verified: row.person_id !== null && row.person_id !== undefined,
  joinedAt: row.created_at,
});

const invitation = (row) => ({
  id: row.id,
  contact: CONTACT_LABEL[row.contact_kind] ?? 'Invitation',
  role: row.role,
  permissions: row.permissions ?? [],
  expiresAt: row.expires_at,
  createdAt: row.created_at,
});

/**
 * A business's team (PRD 5.11): owners, managers, and staff with chosen permissions. Owner only, and every change needs
 * a fresh re-auth; the router enforces both from the contract (src/contracts/api/team.js), and staff reach any other
 * route only through its named permission (src/contracts/api/access.js). This module adds no second rule.
 *
 * - Nobody joins by having their number typed in, nor without saying yes. team.invite stores a keyed hash of the phone
 *   or email and a hashed code, for INVITE_DAYS, and gives the owner the code once to pass on; the account appears only
 *   when the person, signed in with that identity proved, accepts with the code (auth.acceptInvite -> acceptInvite).
 *   Until then team.list shows the invitation only (kind of contact, role, dates): nothing about the person.
 * - A business always has at least one owner: the last owner cannot be demoted or removed, by themselves or anyone
 *   (F-49). The owners' rows are locked while the check and the change are made.
 * - team.remove sets removed_at, deletes the switcher pairs naming the account, and revokes every session it has and
 *   the refresh families that are in this account, in one transaction: web and app both answer 401 on their next request
 *   (F-47). The person's families in their other businesses are theirs and stay: one business never signs a person out
 *   of another.
 * - team.update changes role and permissions only. Permissions count only for staff and are cleared for any other role.
 * - Every change writes an audit row with ids, roles and permissions: never a number or an email.
 */
export const team = {
  name: 'team',
  /**
   * Seats in use, for team.invite's limit (staff.seats): every owner, manager and staff account still on the team past
   * the first owner, and every invitation still open, whatever its role. A role change neither takes nor frees a seat.
   * The database counts the same way and holds the limit on every write that takes a seat (migration 1016).
   */
  counters: (ctx) => ({
    'team.seats': async () => {
      const [row] = await ctx.db.query(
        `SELECT GREATEST((SELECT count(*) FROM users WHERE tenant_id = $1 AND role IN ('owner', 'manager', 'staff') AND removed_at IS NULL) - 1, 0)
              + (SELECT count(*) FROM team_invites WHERE tenant_id = $1 AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > now()) AS used`,
        [tenantId()],
      );
      return Number(row.used);
    },
  }),
  api(ctx) {
    const secret = () => ctx.config.sessionSecret;
    const platform = () => ctx.db.platform ?? ctx.db;

    async function lockOwners(t) {
      return t.query(`SELECT id FROM users WHERE tenant_id = $1 AND role = 'owner' AND removed_at IS NULL ORDER BY id FOR UPDATE`, [tenantId()]);
    }

    async function lockMember(t, id) {
      const [row] = await t.query(
        'SELECT id, name, phone, role, permissions, person_id, created_at FROM users WHERE tenant_id = $1 AND id = $2 AND role = ANY($3) AND removed_at IS NULL FOR UPDATE',
        [tenantId(), id, SELLER_ROLES],
      );
      if (!row) throw new ApiError('not_found');
      return row;
    }

    return {
      'team.list': async ({ query, user }) => {
        const after = query.cursor ? readCursor(query.cursor, (key) => key.length === 1 && isRowId(key[0]))[0] : 0;
        const rows = await ctx.db.query(
          `SELECT id, name, phone, role, permissions, person_id, created_at FROM users
           WHERE tenant_id = $1 AND role = ANY($2) AND removed_at IS NULL AND id > $3 ORDER BY id LIMIT $4`,
          [tenantId(), SELLER_ROLES, after, query.limit + 1],
        );
        const invites = await ctx.db.query(
          `SELECT id, contact_kind, role, permissions, expires_at, created_at FROM team_invites
           WHERE tenant_id = $1 AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > now() ORDER BY id`,
          [tenantId()],
        );
        const listed = pageOfFetched(rows, query.limit, (row) => [row.id]);
        return { items: listed.items.map((row) => member(row, user)), nextCursor: listed.nextCursor, invites: invites.map(invitation) };
      },

      'team.invite': async ({ body, user }) => {
        const contact = readContact(body.contact);
        const permissions = body.role === 'staff' ? unique(body.permissions) : [];
        const contactHash = subjectHash(secret(), contact.kind, contact.subject);
        const token = newToken(32);
        const row = await ctx.db.tx(async (t) => {
          // A new invitation to the same contact replaces the one before, taken up or not yet.
          await t.query(
            'UPDATE team_invites SET revoked_at = now() WHERE tenant_id = $1 AND contact_kind = $2 AND contact_hash = $3 AND accepted_at IS NULL AND revoked_at IS NULL',
            [tenantId(), contact.kind, contactHash],
          );
          const [made] = await t.query(
            `INSERT INTO team_invites (tenant_id, contact_kind, contact_hash, role, permissions, token_hash, invited_by, expires_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, now() + make_interval(days => $8::int))
             RETURNING id, contact_kind, role, permissions, expires_at, created_at`,
            [tenantId(), contact.kind, contactHash, body.role, permissions, tokenHash(token), user.id, INVITE_DAYS],
          );
          await writeAudit(t, { actor: `user:${user.id}`, action: 'team.invite', target: `invite:${made.id}`, details: { inviteId: made.id, contactKind: contact.kind, role: body.role, permissions } });
          return made;
        });
        log.info('team.invited', { inviteId: row.id, role: body.role });
        // Taken up only when the person accepts with this code, signed in with this identity proved; never here.
        return { ...invitation(row), code: token };
      },

      'team.update': async ({ params, body, user }) => {
        const row = await ctx.db.tx(async (t) => {
          const owners = await lockOwners(t);
          const target = await lockMember(t, params.id);
          const role = body.role ?? target.role;
          if (target.role === 'owner' && role !== 'owner' && owners.length <= 1) throw new ApiError('conflict', LAST_OWNER);
          const permissions = role === 'staff' ? unique(body.permissions ?? (target.role === 'staff' ? target.permissions : [])) : [];
          const [updated] = await t.query(
            'UPDATE users SET role = $3, permissions = $4 WHERE tenant_id = $1 AND id = $2 RETURNING id, name, phone, role, permissions, person_id, created_at',
            [tenantId(), target.id, role, permissions],
          );
          await writeAudit(t, {
            actor: `user:${user.id}`, action: 'team.update', target: `user:${target.id}`,
            details: { userId: target.id, from: { role: target.role, permissions: target.role === 'staff' ? target.permissions : [] }, to: { role, permissions } },
          });
          return updated;
        });
        log.info('team.updated', { userId: row.id, role: row.role });
        return member(row, user);
      },

      'team.remove': async ({ params, user }) => {
        const removed = await platform().tx(async (t) => {
          const owners = await lockOwners(t);
          const target = await lockMember(t, params.id);
          if (target.role === 'owner' && owners.length <= 1) throw new ApiError('conflict', LAST_OWNER);
          await t.query('UPDATE users SET removed_at = now() WHERE tenant_id = $1 AND id = $2', [tenantId(), target.id]);
          await t.query('DELETE FROM memberships WHERE (tenant_id = $1 AND user_id = $2) OR (member_tenant_id = $1 AND member_user_id = $2)', [tenantId(), target.id]);
          await t.query('UPDATE sessions SET revoked_at = now() WHERE tenant_id = $1 AND user_id = $2 AND revoked_at IS NULL', [tenantId(), target.id]);
          // Only the families in this account: one whose live refresh token is for it, or one with a session here and
          // nothing live anywhere else. The person's other businesses keep their sessions.
          const mine = target.person_id ? await t.query(
            `SELECT f.id FROM token_families f
              WHERE f.subject_kind = 'user' AND f.person_id = $3 AND f.revoked_at IS NULL AND (
                EXISTS (SELECT 1 FROM refresh_tokens r WHERE r.family_id = f.id AND r.used_at IS NULL AND r.expires_at > now() AND r.tenant_id = $1 AND r.user_id = $2)
                OR (EXISTS (SELECT 1 FROM sessions s WHERE s.family_id = f.id AND s.tenant_id = $1 AND s.user_id = $2)
                    AND NOT EXISTS (SELECT 1 FROM refresh_tokens r WHERE r.family_id = f.id AND r.used_at IS NULL AND r.expires_at > now() AND (r.tenant_id <> $1 OR r.user_id <> $2))
                    AND NOT EXISTS (SELECT 1 FROM sessions s WHERE s.family_id = f.id AND s.revoked_at IS NULL AND s.expires_at > now() AND (s.tenant_id <> $1 OR s.user_id <> $2))))`,
            [tenantId(), target.id, Number(target.person_id)],
          ) : [];
          const families = mine.length ? await revokeFamilies(t, { familyIds: mine.map((f) => Number(f.id)), reason: 'staff_removed' }) : [];
          await writeAudit(t, { actor: `user:${user.id}`, action: 'team.remove', target: `user:${target.id}`, details: { userId: target.id, role: target.role, families: families.length } });
          return target;
        });
        log.info('team.removed', { userId: removed.id });
      },
    };
  },
};
