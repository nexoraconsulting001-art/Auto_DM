import crypto from 'node:crypto';
import { STORE_LIMITS } from '../../contracts/orders.js';
import { tenantId } from '../../tenancy.js';
import { mergeLines } from '../checkout/pricing.js';

/**
 * The server cart (PRD 9.2): one open cart per shopper at one business, mirrored from the browser's bag once the shopper is
 * signed in, so a second device (S-06) and the reminders (9.15) see it. It holds products, variants and quantities, never a
 * price. Every line names a product of this business; a variant must be that product's, or the line is dropped.
 *
 *   lines(shopperId)                    the open cart's lines, oldest first
 *   replace(shopperId, lines, { visitorId })  the bag as it is now: merged, 10 a line, 50 lines. An empty bag closes the cart.
 *   add(shopperId, lines, { visitorId })      these lines join the open cart (the app's reorder): merged and capped as replace does
 *   ordered(shopperId)                  the order was placed: the cart is closed, and the next bag starts a new one
 */
export function cartRepo(db) {
  const openLines = (shopperId, q = db) => q.query(
    `SELECT l.product_id AS "productId", l.variant_id AS "variantId", l.qty FROM cart_lines l JOIN carts c ON c.tenant_id = l.tenant_id AND c.id = l.cart_id
     WHERE c.tenant_id = $1 AND c.shopper_id = $2 AND c.status = 'active' ORDER BY l.id`,
    [tenantId(), shopperId],
  );

  /** The open cart becomes exactly these lines (merged, 10 a line, 50 lines), on an open transaction. */
  async function write(t, shopperId, linesIn, visitorId) {
    const tid = tenantId();
    const lines = mergeLines(linesIn).map((l) => ({ ...l, qty: Math.min(STORE_LIMITS.maxQtyPerLine, l.qty) })).slice(0, STORE_LIMITS.maxCartLines);
    if (!lines.length) {
      await t.query(`UPDATE carts SET status = 'emptied', updated_at = now() WHERE tenant_id = $1 AND shopper_id = $2 AND status = 'active'`, [tid, shopperId]);
      return [];
    }
    const [cart] = await t.query(
      `INSERT INTO carts (tenant_id, shopper_id, visitor_id) VALUES ($1, $2, $3)
       ON CONFLICT (tenant_id, shopper_id) WHERE status = 'active'
       DO UPDATE SET updated_at = now(), last_activity_at = now(), visitor_id = COALESCE(EXCLUDED.visitor_id, carts.visitor_id)
       RETURNING id`,
      [tid, shopperId, visitorId],
    );
    await t.query('DELETE FROM cart_lines WHERE tenant_id = $1 AND cart_id = $2', [tid, cart.id]);
    await t.query(
      `INSERT INTO cart_lines (tenant_id, cart_id, product_id, variant_id, qty)
       SELECT $1, $2, x.product_id, x.variant_id, x.qty FROM unnest($3::int[], $4::int[], $5::int[]) WITH ORDINALITY AS x(product_id, variant_id, qty, n)
       WHERE EXISTS (SELECT 1 FROM products p WHERE p.tenant_id = $1 AND p.id = x.product_id)
         AND (x.variant_id IS NULL OR EXISTS (SELECT 1 FROM product_variants v WHERE v.tenant_id = $1 AND v.id = x.variant_id AND v.product_id = x.product_id))
       ORDER BY x.n`,
      [tid, cart.id, lines.map((l) => l.productId), lines.map((l) => l.variantId), lines.map((l) => l.qty)],
    );
    return openLines(shopperId, t);
  }

  return {
    lines: openLines,

    replace(shopperId, linesIn, { visitorId = null } = {}) {
      return db.tx((t) => write(t, shopperId, linesIn, visitorId));
    },

    /** The lines join what the open cart holds, in one transaction with the cart row locked. */
    add(shopperId, linesIn, { visitorId = null } = {}) {
      return db.tx(async (t) => {
        await t.query(`SELECT id FROM carts WHERE tenant_id = $1 AND shopper_id = $2 AND status = 'active' FOR UPDATE`, [tenantId(), shopperId]);
        return write(t, shopperId, [...(await openLines(shopperId, t)), ...linesIn], visitorId);
      });
    },

    async ordered(shopperId) {
      await db.query(`UPDATE carts SET status = 'ordered', updated_at = now() WHERE tenant_id = $1 AND shopper_id = $2 AND status = 'active'`, [tenantId(), shopperId]);
    },
  };
}

/** A guest cart lives this long after its last change (P-28). */
export const GUEST_CART_IDLE_DAYS = 30;

/**
 * The shopper app's guest cart (P-28, migration 1045): the bag of a guest app session, which has no shopper. One per guest
 * install (its session's token family) at one business, keyed by a random guest id, read only for that family's live session.
 * Merged, 10 a line and 50 lines as the signed-in cart; no prices; gone after GUEST_CART_IDLE_DAYS idle or once the family ends.
 *
 *   lines(familyId)            the guest cart's lines, oldest first ([] once it has expired)
 *   replace(familyId, lines)   the bag as it is now; an empty bag removes the cart
 *   take(familyId)             the lines, and the cart removed: what signing in moves into the shopper's cart
 *   purge()                    expired carts and the carts of ended families, every business (db.platform; the hourly job)
 */
export function guestCartRepo(db) {
  const openLines = (familyId, q = db) => q.query(
    `SELECT l.product_id AS "productId", l.variant_id AS "variantId", l.qty FROM guest_cart_lines l JOIN guest_carts c ON c.tenant_id = l.tenant_id AND c.id = l.cart_id
     WHERE c.tenant_id = $1 AND c.family_id = $2 AND c.expires_at > now() ORDER BY l.id`,
    [tenantId(), familyId],
  );
  const remove = (familyId, q = db) => q.query('DELETE FROM guest_carts WHERE tenant_id = $1 AND family_id = $2', [tenantId(), familyId]);

  return {
    lines: openLines,

    replace(familyId, linesIn) {
      return db.tx(async (t) => {
        const tid = tenantId();
        const lines = mergeLines(linesIn).map((l) => ({ ...l, qty: Math.min(STORE_LIMITS.maxQtyPerLine, l.qty) })).slice(0, STORE_LIMITS.maxCartLines);
        if (!lines.length) {
          await remove(familyId, t);
          return [];
        }
        const [cart] = await t.query(
          `INSERT INTO guest_carts (tenant_id, guest_id, family_id, expires_at) VALUES ($1, $2, $3, now() + make_interval(days => $4::int))
           ON CONFLICT (tenant_id, family_id) DO UPDATE SET updated_at = now(), expires_at = EXCLUDED.expires_at
           RETURNING id`,
          [tid, crypto.randomUUID(), familyId, GUEST_CART_IDLE_DAYS],
        );
        await t.query('DELETE FROM guest_cart_lines WHERE tenant_id = $1 AND cart_id = $2', [tid, cart.id]);
        await t.query(
          `INSERT INTO guest_cart_lines (tenant_id, cart_id, product_id, variant_id, qty)
           SELECT $1, $2, x.product_id, x.variant_id, x.qty FROM unnest($3::int[], $4::int[], $5::int[]) WITH ORDINALITY AS x(product_id, variant_id, qty, n)
           WHERE EXISTS (SELECT 1 FROM products p WHERE p.tenant_id = $1 AND p.id = x.product_id)
             AND (x.variant_id IS NULL OR EXISTS (SELECT 1 FROM product_variants v WHERE v.tenant_id = $1 AND v.id = x.variant_id AND v.product_id = x.product_id))
           ORDER BY x.n`,
          [tid, cart.id, lines.map((l) => l.productId), lines.map((l) => l.variantId), lines.map((l) => l.qty)],
        );
        return openLines(familyId, t);
      });
    },

    take(familyId) {
      return db.tx(async (t) => {
        await t.query('SELECT id FROM guest_carts WHERE tenant_id = $1 AND family_id = $2 FOR UPDATE', [tenantId(), familyId]);
        const lines = await openLines(familyId, t);
        await remove(familyId, t);
        return lines;
      });
    },

    async purge() {
      await db.query(
        `DELETE FROM guest_carts c WHERE c.expires_at < now()
            OR EXISTS (SELECT 1 FROM token_families f WHERE f.tenant_id = c.tenant_id AND f.id = c.family_id AND f.revoked_at IS NOT NULL)`,
      );
    },
  };
}

/** Signing in from a guest app session: the guest's bag joins the shopper's cart, and the guest cart is gone. */
export async function moveGuestCart(db, previous, shopperId) {
  if (!previous?.guest || !previous.familyId) return;
  const lines = await guestCartRepo(db).take(previous.familyId);
  if (lines.length) await cartRepo(db).add(shopperId, lines);
}
