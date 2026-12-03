import { ProviderError } from '../../adapters/http.js';
import { ApiError } from '../../contracts/api/index.js';
import { log, reportError } from '../../platform/log.js';
import { tenantId, withTenant } from '../../tenancy.js';
import { writeAudit } from '../audit/index.js';
import { changeOrder, changeRow } from '../orders/state.js';
import { postRefundShortfall } from '../payments/balance.js';
import { PaymentError, holdPayout, isGatewayId, lockOrder, paiseOf, raiseAlert, rupees, writeGap, writeLine } from '../payments/util.js';

/**
 * Refunds (PRD 9.8), built with the payments service (ctx.refunds).
 *
 *   create(orderId, { amountPaise, reason, paymentId?, reference?, returnId?, idempotencyKey, actor })
 *       The refund row is written first, inside what is left of the payment: the order and the payment are locked, the
 *       amount is checked against what the payment captured less every refund not failed, and the database checks the same
 *       again (S-28), so two refunds at the same moment can't both pass the limit. Then the gateway is asked, outside any
 *       transaction, with a key that makes a repeat the same refund. A cash-on-delivery payment is refunded by hand: 'manual',
 *       with the reference of how the money went back, and processed at once.
 *   createByOwner(orderId, body, user)   the API's: the route is fresh (a re-auth in the last few minutes, 5.11), and here
 *                                        the caller must still be the owner and within REFUND_LIMIT; then create.
 *   retry(refundId, actor)               a failed gateway refund, asked again with the same key.
 *   applyGatewayRefund({ paymentId, refund, type })   a refund webhook (9.7).
 *   onCancelled(orderId)                 order.cancelled: a shopper's own cancellation is refunded at once (S-56, S-69);
 *                                        any other cancellation of a paid order prompts the owner (S-31).
 *   sweep()                              refunds whose gateway answer was lost are looked up again (by their key or note).
 *
 * A refund is made at the gateway once whatever the gateway does with its idempotency header (R10-PAY M1): the adapter
 * looks for a refund of the payment carrying this refund's key or note before it asks, and asks once; a lost answer is
 * looked up again by the sweep. A second gateway refund for one refund of ours, found by that lookup or reported by a
 * webhook, is a refund_mismatch gap and a critical ops alert, never booked as refunded or on the seller's balance.
 *
 * Processing a refund moves the order to partially_refunded or refunded, adds to the running totals, writes the statement's
 * refund line, and in managed mode records the matching part of the seller's Route transfer taken back and its line (S-75),
 * and what the reversal could not bring back as a debit on the seller's balance (M-4, payments/balance.js), taken from its
 * later transfers. In own mode nothing is reversed (S-76). Every refund is in the audit log.
 */
const RETRYING = 'retrying';
/** The payment ran on an own gateway account the store has since replaced: refunded there by the owner, never retried here. */
const ACCOUNT_CHANGED = 'account_changed';
/** The gateway reported a refund that doesn't fit ours (another amount, or more than is left): held for ops, never re-asked. */
const GATEWAY_MISMATCH = 'gateway_mismatch';
/** Refunds one owner may ask for in a window: enough for a day of returns, not for a runaway script. */
const REFUND_LIMIT = Object.freeze({ limit: 30, windowMs: 15 * 60_000 });

export const toRefund = (row) => ({
  id: Number(row.id), orderId: row.order_id, paymentId: Number(row.payment_id), amountPaise: Number(row.amount_paise), status: row.status, method: row.method,
  reference: row.reference, reason: row.reason, reversalStatus: row.reversal_status, reversalPaise: Number(row.reversal_paise), createdAt: row.created_at, processedAt: row.processed_at,
});

/** The key the gateway knows a refund by. The managed account serves every business, so it names the business too. */
const gatewayKey = (row) => `t${row.tenant_id}-r${row.id}`;
/** A managed refund takes back the seller's transfer (S-75); own mode (S-76) and a duplicate payment (never sent) have none. */
const reversalOf = (payment) => (payment.mode === 'managed' && payment.purpose !== 'duplicate' ? 'pending' : 'none');

const amountField = (message) => new ApiError('validation_failed', message, { fields: { amountPaise: message } });

export function createRefunds(ctx, payments) {
  const { db } = ctx;
  const platformDb = db.platform ?? db;
  const kick = () => ctx.orderEvents?.kick?.();

  /** What other refunds already hold of a payment: every one not failed, and a failed one being tried again. */
  async function held(t, paymentId, exceptId = 0) {
    const [{ used }] = await t.query(
      `SELECT COALESCE(sum(amount_paise), 0) AS used FROM refunds WHERE tenant_id = $1 AND payment_id = $2 AND id <> $3 AND (status <> 'failed' OR error_code = $4)`,
      [tenantId(), paymentId, exceptId, RETRYING],
    );
    return Number(used);
  }

  /** Inside the caller's transaction, with the order locked: the refund processed and everything that follows from it. */
  async function markProcessed(t, refundId, { gatewayRefundId = null, reversal = null, actor = 'system' } = {}) {
    // The order, then the payment, then the refund: the same order every change here takes its locks in.
    const [found] = await t.query('SELECT order_id, payment_id FROM refunds WHERE tenant_id = $1 AND id = $2', [tenantId(), refundId]);
    if (!found) return null;
    const order = await lockOrder(t, found.order_id);
    const [payment] = await t.query('SELECT * FROM payments WHERE tenant_id = $1 AND id = $2 FOR UPDATE', [tenantId(), found.payment_id]);
    const [refund] = await t.query('SELECT * FROM refunds WHERE tenant_id = $1 AND id = $2 FOR UPDATE', [tenantId(), refundId]);
    if (refund.status === 'processed') return refund;
    const amount = Number(refund.amount_paise);
    const set = { processed_at: new Date(), error_code: '' };
    // A refund tried again after the gateway failed it is now the new gateway refund, not the failed one.
    const retried = refund.status === 'failed' && refund.error_code === RETRYING;
    if (gatewayRefundId && (!refund.gateway_refund_id || (retried && refund.gateway_refund_id !== gatewayRefundId))) set.gateway_refund_id = gatewayRefundId;

    // Managed: the same part of the seller's Route transfer comes back (S-75). Own mode never has one (S-76). A reversal that
    // Route's transfer.reversed already matched to this refund (payments.applyTransfer) is not counted again (money-7).
    let reversedPaise = 0;
    // What Route reports it took back from the transfer with this refund, all of it (R10-PAY M7): never capped to the refund.
    let takenPaise = 0;
    let excessPaise = 0;
    // A shopper's second payment (purpose 'duplicate', atk-money-2) was never sent to the seller: nothing to take back.
    const duplicate = payment.purpose === 'duplicate';
    if (payment.mode === 'managed' && !duplicate && refund.reversal_status !== 'reversed') {
      const room = Number(payment.transfer_paise) - Number(payment.reversed_paise);
      const got = paiseOf(reversal?.amountPaise);
      if (got && got > 0) {
        // The refund is covered up to its amount; anything Route took beyond it is the seller's money held for review.
        reversedPaise = Math.min(got, amount);
        takenPaise = Math.min(got, Math.max(0, room));
        excessPaise = got - reversedPaise;
        Object.assign(set, { reversal_status: 'reversed', reversal_paise: reversedPaise, reversal_id: isGatewayId(reversal.id) ? reversal.id : null });
      } else {
        // Not taken back with the refund. Nothing can come back later from a transfer that has settled, was kept back whole
        // for the seller's balance, or has nothing left: all of it is recovered from the seller's balance ('recover').
        // Otherwise Route's transfer.reversed is still to come ('pending', payments.applyTransfer).
        const final = payment.transfer_status === 'settled' || payment.transfer_status === 'withheld' || room <= 0;
        set.reversal_status = final ? 'recover' : 'pending';
      }
    }
    const moved = await changeRow(t, 'refunds', refund.id, 'processed', { set, ifAllowed: true });
    if (!moved.changed) return moved.row;

    const paymentSet = { refunded_paise: Number(payment.refunded_paise) + amount };
    if (takenPaise) {
      paymentSet.reversed_paise = Number(payment.reversed_paise) + takenPaise;
      if (paymentSet.reversed_paise >= Number(payment.transfer_paise)) paymentSet.transfer_status = 'reversed';
    }
    if (excessPaise > 0) {
      paymentSet.needs_review = true;
      await holdPayout(t, { order, row: payment, to: 'reversed', details: { reason: 'reversal_excess', refundId: Number(refund.id), refundPaise: amount, reversedPaise: reversedPaise + excessPaise } });
    }
    if (duplicate && paymentSet.refunded_paise >= Number(payment.amount_paise)) paymentSet.needs_review = false;
    await changeRow(t, 'payments', payment.id, payment.status, { set: paymentSet });
    if (duplicate) {
      // Given back as it came: the order, its paid and refunded totals, the seller's statement and its GST documents are
      // about the sale, which this never was.
      await writeAudit(t, { actor, action: 'refund.processed', target: `order:${order.id}`, details: { refundId: Number(refund.id), amountPaise: amount, method: refund.method, reversedPaise: 0, duplicate: true } });
      return moved.row;
    }

    const refunded = Number(order.refunded_paise) + amount;
    const target = refunded >= Number(order.paid_paise) ? 'refunded' : 'partially_refunded';
    await changeOrder(t, order.id, { payment: target, actor, reason: 'refund processed', set: { refunded_paise: refunded }, ifAllowed: true });

    const ref = `refund:${refund.id}`;
    await writeLine(t, { orderId: order.id, kind: 'refund', amountPaise: -amount, ref });
    if (reversedPaise) await writeLine(t, { orderId: order.id, kind: 'transfer_reversal', amountPaise: -reversedPaise, ref });
    // What the reversal could not bring back is owed by the seller: posted once, and taken from its next transfers (M-4).
    const owed = await postRefundShortfall(t, { refund: moved.row, payment, actor });
    if (set.reversal_status === 'recover') {
      const balance = owed ? ` Its balance is now ${rupees(owed.balancePaise)}, taken from its next payouts.` : '';
      await raiseAlert(t, { kind: 'refund.recover', audience: 'ops', message: `A refund on order ${order.order_number} could not be taken back from the seller's payout: ${rupees(amount)} is on the seller's balance.${balance}`, target: `order:${order.id}`, dedupeKey: `refund-recover:${refund.id}` });
    }
    await writeAudit(t, { actor, action: 'refund.processed', target: `order:${order.id}`, details: { refundId: Number(refund.id), amountPaise: amount, method: refund.method, reversedPaise } });
    return moved.row;
  }

  /** Inside the caller's transaction: the gateway refused the refund. A processed refund never becomes failed. */
  async function markFailed(t, refundId, code) {
    const [refund] = await t.query('SELECT order_id FROM refunds WHERE tenant_id = $1 AND id = $2', [tenantId(), refundId]);
    if (!refund) return null;
    const order = await lockOrder(t, refund.order_id);
    const moved = await changeRow(t, 'refunds', refundId, 'failed', { ifAllowed: true, set: { error_code: String(code || 'refused').replace(/[^A-Za-z0-9_]/g, '').slice(0, 80) || 'refused' } });
    if (moved.row.status === 'failed') {
      const message = moved.row.error_code === ACCOUNT_CHANGED
        ? `A refund of ${rupees(moved.row.amount_paise)} on order ${order.order_number} can’t be sent: the payment was taken on a payment account this store no longer uses. Refund it from that account’s own dashboard.`
        : `A refund of ${rupees(moved.row.amount_paise)} on order ${order.order_number} didn’t go through. Try it again from the order.`;
      await raiseAlert(t, { kind: 'refund.failed', severity: 'critical', message, target: `order:${order.id}`, dedupeKey: `refund-failed:${refundId}:${Math.floor(Date.now() / 3_600_000)}` });
      await writeAudit(t, { actor: 'system', action: 'refund.failed', target: `order:${order.id}`, details: { refundId: Number(refundId), code: moved.row.error_code } });
    }
    return moved.row;
  }

  const reread = async (refundId) => (await db.query('SELECT * FROM refunds WHERE tenant_id = $1 AND id = $2', [tenantId(), refundId]))[0];

  /** Asks the gateway for one refund that is requested, or failed and being tried again. Outside any transaction. */
  async function submit(refundId, actor = 'system') {
    const [row] = await db.query(
      `SELECT r.*, p.mode, p.account_ref, p.gateway_payment_id FROM refunds r JOIN payments p ON p.tenant_id = r.tenant_id AND p.id = r.payment_id
       WHERE r.tenant_id = $1 AND r.id = $2`,
      [tenantId(), refundId],
    );
    if (!row || row.method !== 'gateway' || !(row.status === 'requested' || (row.status === 'failed' && row.error_code === RETRYING))) return row;
    // A refund the gateway already gave an id is looked up by it, never asked for again (money-13): a second ask would rest on
    // the gateway still holding the idempotency key. A refund whose answer was lost goes through the adapter's refund(), which
    // looks for it among the payment's refunds by its key and note before it asks (R10-PAY M1).
    const lookUp = row.status === 'requested' && isGatewayId(row.gateway_refund_id);
    let answer;
    try {
      const creds = await payments.settings.credentials(row.mode, { accountRef: row.account_ref });
      answer = lookUp
        ? await creds.adapter.fetchRefund(creds.account, row.gateway_payment_id, row.gateway_refund_id)
        : await creds.adapter.refund(creds.account, row.gateway_payment_id, { amountPaise: Number(row.amount_paise), idempotencyKey: gatewayKey(row), notes: { refund: String(row.id) } });
    } catch (err) {
      if (err instanceof PaymentError) return db.tx((t) => markFailed(t, row.id, err.reason === ACCOUNT_CHANGED ? ACCOUNT_CHANGED : 'account_unavailable'));
      if (!(err instanceof ProviderError)) throw err;
      // A refund looked up and not found, or refused, is left as it is: its webhook, or a person, settles it.
      if (err.delivery === 'none' && !lookUp) return db.tx((t) => markFailed(t, row.id, err.code || err.kind));
      if (lookUp) {
        log.warn('refunds.lookup_failed', { refundId: Number(row.id), kind: err.kind });
        return reread(row.id);
      }
      // The gateway may have made it: the sweep asks again, and the adapter finds it by its note before asking.
      log.warn('refunds.gateway_unanswered', { refundId: Number(row.id), kind: err.kind });
      return reread(row.id);
    }
    for (const extra of answer?.duplicates ?? []) await duplicateRefund(row, extra);
    if (answer?.status === 'failed') return db.tx((t) => markFailed(t, row.id, 'gateway_failed'));
    if (answer?.status === 'processed') {
      const off = differs(row, answer);
      if (off) return mismatch(row, { id: answer.id, amountPaise: answer.amountPaise }, off);
      const done = await db.tx((t) => markProcessed(t, row.id, { gatewayRefundId: isGatewayId(answer.id) ? answer.id : null, reversal: answer.reversal, actor }));
      await readReversal(row.payment_id);
      kick();
      return (await reread(row.id)) ?? done;
    }
    // Pending at the gateway: its webhook, or the sweep, finishes it.
    if (isGatewayId(answer?.id)) await db.query('UPDATE refunds SET gateway_refund_id = $3 WHERE tenant_id = $1 AND id = $2 AND gateway_refund_id IS NULL', [tenantId(), row.id, answer.id]);
    return reread(row.id);
  }

  async function create(orderId, { amountPaise, reason = '', paymentId, reference = '', returnId, idempotencyKey, actor }) {
    const amount = Number(amountPaise);
    if (!Number.isSafeInteger(amount) || amount <= 0) throw amountField('Enter an amount to refund');
    let placed;
    try {
      placed = await db.tx(async (t) => {
        const order = await lockOrder(t, orderId);
        if (!order) throw new ApiError('not_found', 'We couldn’t find that order.');
        const [same] = await t.query('SELECT * FROM refunds WHERE tenant_id = $1 AND idempotency_key = $2', [tenantId(), idempotencyKey]);
        if (same) {
          if (same.order_id !== order.id || Number(same.amount_paise) !== amount) throw new ApiError('conflict', 'That refund was already asked for with different details. Refresh and try again.');
          return { row: same, repeat: true };
        }
        if (order.flow !== 'checkout') throw new ApiError('conflict', 'This order was paid outside the store’s checkout. Refund it the way it was paid.');
        // Every captured payment of the order, locked in one order so two refunds never wait on each other.
        const captured = await t.query(`SELECT * FROM payments WHERE tenant_id = $1 AND order_id = $2 AND status = 'captured' ORDER BY id FOR UPDATE`, [tenantId(), order.id]);
        if (!captured.length) throw new ApiError('conflict', 'Nothing has been paid on this order yet, so there is nothing to refund.');
        const left = new Map();
        for (const p of captured) left.set(Number(p.id), Number(p.amount_paise) - (await held(t, p.id)));
        const total = [...left.values()].reduce((a, b) => a + b, 0);
        if (amount > total) throw amountField(total > 0 ? `You can refund at most ${rupees(total)} on this order.` : 'This order has been refunded in full already.');
        // A shopper's extra payment first (atk-money-2: what they paid twice is owed whatever else is refunded), but never for
        // a return, which gives back the goods' money; then online, newest first; cash collected at the door last.
        const rank = (p) => (p.purpose === 'duplicate' ? (returnId ? 2 : -1) : p.provider === 'cod' ? 1 : 0);
        const preferred = [...captured].sort((a, b) => rank(a) - rank(b) || Number(b.id) - Number(a.id));
        const payment = paymentId ? captured.find((p) => Number(p.id) === Number(paymentId)) : preferred.find((p) => left.get(Number(p.id)) >= amount);
        if (paymentId && !payment) throw new ApiError('validation_failed', 'That payment isn’t a captured payment of this order.', { fields: { paymentId: 'Pick a payment of this order' } });
        if (!payment || amount > left.get(Number(payment.id))) {
          const most = Math.max(...[...left.values()]);
          throw amountField(`This order was paid in parts: refund at most ${rupees(most)} at a time.`);
        }
        const manual = payment.provider === 'cod';
        const ref = String(reference ?? '').trim();
        if (manual && !ref) throw new ApiError('validation_failed', 'Enter how the money was paid back, such as the UPI reference.', { fields: { reference: 'Enter the UPI reference or receipt number' } });
        if (!manual && !payment.gateway_payment_id) throw new ApiError('conflict', 'This payment can’t be refunded through the gateway yet.');
        const [row] = await t.query(
          `INSERT INTO refunds (tenant_id, order_id, payment_id, amount_paise, method, reference, reason, requested_by, idempotency_key, reversal_status)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING *`,
          [tenantId(), order.id, payment.id, amount, manual ? 'manual' : 'gateway', manual ? ref.slice(0, 100) : '', String(reason ?? '').slice(0, 300), actor, idempotencyKey, reversalOf(payment)],
        );
        await writeAudit(t, { actor, action: 'refund.request', target: `order:${order.id}`, details: { refundId: Number(row.id), amountPaise: amount, method: row.method, paymentId: Number(payment.id), ...(returnId ? { returnId: Number(returnId) } : {}) } });
        if (manual) return { row: await markProcessed(t, row.id, { actor }), manual: true };
        return { row };
      });
    } catch (err) {
      // What the database itself refused: a refund past what was captured (another refund got there first), or the same key twice at once.
      if (err?.constraint === 'refunds_within_captured') throw amountField('That is more than is left to refund on this payment.');
      if (err?.code === '23505' && /idempotency/.test(err.constraint ?? '')) {
        const [same] = await db.query('SELECT * FROM refunds WHERE tenant_id = $1 AND idempotency_key = $2', [tenantId(), idempotencyKey]);
        if (same) return toRefund(same);
      }
      throw err;
    }
    if (placed.manual) kick();
    if (placed.manual || placed.row.method !== 'gateway' || placed.row.status === 'processed') return toRefund(placed.row);
    // A repeat of a refund still with the gateway asks again: the adapter finds the refund already made before it asks.
    return toRefund(await submit(placed.row.id, actor));
  }

  async function createByOwner(orderId, body, user) {
    const limit = await ctx.platform.rateLimit.hit('refund_create', `${tenantId()}:${user.id}`, REFUND_LIMIT);
    if (!limit.allowed) throw new ApiError('rate_limited', 'Too many refunds at once. Wait a few minutes and try again.');
    // The fresh re-auth is the router's (the route is marked fresh); the role is checked again on the person's own row.
    const [me] = await db.query('SELECT id, role FROM users WHERE tenant_id = $1 AND id = $2 AND removed_at IS NULL', [tenantId(), Number(user.id)]);
    if (!me || me.role !== 'owner') {
      log.warn('refunds.not_owner', { userId: user.id });
      throw new ApiError('forbidden');
    }
    const { password: _ignored, ...rest } = body ?? {};
    return create(orderId, { ...rest, actor: `user:${user.id}` });
  }

  async function retry(refundId, actor) {
    const id = Number(refundId);
    const ready = await db.tx(async (t) => {
      const [found] = await t.query('SELECT order_id FROM refunds WHERE tenant_id = $1 AND id = $2', [tenantId(), id]);
      if (!found) return null;
      await lockOrder(t, found.order_id);
      const [refund] = await t.query('SELECT * FROM refunds WHERE tenant_id = $1 AND id = $2 FOR UPDATE', [tenantId(), id]);
      if (refund.status === 'processed') return { row: refund, done: true };
      if (refund.method !== 'gateway') throw new ApiError('conflict', 'A refund paid back by hand isn’t sent to the gateway.');
      if (refund.error_code === ACCOUNT_CHANGED) throw new ApiError('conflict', 'This payment was taken on a payment account this store no longer uses. Refund it from that account’s own dashboard.');
      if (refund.status === 'requested' || refund.error_code === RETRYING) return { row: refund };
      const [payment] = await t.query('SELECT * FROM payments WHERE tenant_id = $1 AND id = $2 FOR UPDATE', [tenantId(), refund.payment_id]);
      if (payment.status !== 'captured' || (await held(t, payment.id, refund.id)) + Number(refund.amount_paise) > Number(payment.amount_paise)) {
        throw new ApiError('conflict', 'The rest of this payment has been refunded already, so this refund can’t be tried again.');
      }
      // Still failed, but holding its amount while the gateway is asked again.
      const moved = await changeRow(t, 'refunds', refund.id, 'failed', { set: { error_code: RETRYING } });
      await writeAudit(t, { actor, action: 'refund.retry', target: `order:${refund.order_id}`, details: { refundId: id } });
      return { row: moved.row };
    });
    if (!ready) return null;
    if (ready.done) return toRefund(ready.row);
    return toRefund(await submit(id, actor));
  }

  /**
   * A refund webhook. Ours is found by the gateway's id, or the id we put in its notes, or, when the gateway's answer to us
   * was lost, as the one refund of that amount still waiting on that payment. A refund made at the gateway itself (the
   * seller's own dashboard) is recorded, so the totals stay true; one that doesn't fit is a gap for ops.
   */
  async function applyGatewayRefund({ paymentId, refund: entity, type }) {
    const status = entity.status || type.slice('refund.'.length);
    // Ours by the gateway's id, or by our note while it has no gateway refund yet (or is being tried again after one failed).
    const [ours] = await db.query(
      `SELECT * FROM refunds WHERE tenant_id = $1 AND payment_id = $2 AND (gateway_refund_id = $3
         OR ($4::bigint IS NOT NULL AND id = $4::bigint AND (gateway_refund_id IS NULL OR (status = 'failed' AND error_code = $5)))) ORDER BY id LIMIT 1`,
      [tenantId(), paymentId, entity.id, entity.noteRefund, RETRYING],
    );
    let target = ours;
    // A gateway refund whose note names a refund of ours it is not: a second refund for that one (R10-PAY M1).
    let named = null;
    if (!target && entity.noteRefund) [named] = await db.query('SELECT * FROM refunds WHERE tenant_id = $1 AND id = $2::bigint', [tenantId(), entity.noteRefund]);
    if (named) return status === 'processed' ? duplicateRefund(named, entity) : 'unknown_refund';
    if (!target && paiseOf(entity.amountPaise)) {
      const waiting = await db.query(
        `SELECT * FROM refunds WHERE tenant_id = $1 AND payment_id = $2 AND gateway_refund_id IS NULL AND method = 'gateway' AND amount_paise = $3 AND (status = 'requested' OR error_code = $4) ORDER BY id`,
        [tenantId(), paymentId, entity.amountPaise, RETRYING],
      );
      if (waiting.length === 1) target = waiting[0];
    }
    if (!target) {
      if (status !== 'processed' || !paiseOf(entity.amountPaise)) return 'unknown_refund';
      return recordOutside(paymentId, entity);
    }
    if (status === 'processed') {
      if (target.status === 'processed') return 'stale';
      // Only what fits ours is recorded as ours (9.7): another amount, or more than the payment has left (a refund failed,
      // replaced, then reported processed after all), is a gap for ops at once, never our amount and never an error retried.
      const off = differs(target, entity);
      if (off) return mismatch(target, entity, off);
      try {
        await db.tx((t) => markProcessed(t, target.id, { gatewayRefundId: entity.id, actor: 'webhook:razorpay' }));
      } catch (err) {
        if (!overCaptured(err)) throw err;
        return mismatch(target, entity, 'over_captured');
      }
      await readReversal(paymentId);
      kick();
      return 'processed';
    }
    if (status === 'failed') {
      if (target.status !== 'requested') return 'stale';
      await db.tx(async (t) => {
        await markFailed(t, target.id, 'gateway_failed');
        // Kept, so a later event about this gateway refund finds this row by it, never by its note or amount.
        await noteGatewayId(t, target.id, entity.id);
      });
      return 'processed';
    }
    await noteGatewayId(db, target.id, entity.id);
    return 'stale';
  }

  /**
   * Managed: once a refund is processed, the seller's transfer is read back from Route and what it reports taken back is
   * recorded (payments.syncReversal, R10-PAY M7). A read that fails is left to the payments check, which reads it again.
   */
  async function readReversal(paymentId) {
    try {
      await payments.syncReversal(Number(paymentId), 'job:refund-reversal');
    } catch (err) {
      reportError(err, { msg: 'refunds.reversal_read_failed', paymentId: Number(paymentId) });
    }
  }

  /**
   * A second gateway refund for one refund of ours (R10-PAY M1): found by the adapter's lookup, or reported by a webhook
   * whose note names a refund it is not. Nothing is recorded as refunded and nothing is posted to the seller's balance: a
   * refund_mismatch gap and a critical ops alert, to recover it with the gateway. -> 'refund_duplicate'
   */
  async function duplicateRefund(ours, gatewayRefund) {
    const id = isGatewayId(gatewayRefund?.id) ? gatewayRefund.id : null;
    if (!id) return 'unknown_refund';
    const amount = paiseOf(gatewayRefund.amountPaise) ?? 0;
    await db.tx(async (t) => {
      const order = await lockOrder(t, ours.order_id);
      const details = { reason: 'duplicate', refundId: Number(ours.id), gatewayRefund: id, oursPaise: Number(ours.amount_paise), gatewayPaise: amount };
      const fresh = await writeGap(t, { kind: 'refund_mismatch', ref: `refund:${ours.id}:dup:${id}`.slice(0, 80), details });
      await raiseAlert(t, {
        kind: 'refund.duplicate', audience: 'ops', severity: 'critical', target: `order:${order.id}`, dedupeKey: `refund-duplicate:${id}`,
        message: `The gateway made a second refund of ${rupees(amount)} for one refund on order ${order.order_number}. It was not recorded as refunded or charged to the seller: recover it with the gateway.`,
      });
      if (fresh) await writeAudit(t, { actor: 'system', action: 'refund.duplicate', target: `order:${order.id}`, details });
    });
    log.warn('refunds.gateway_duplicate', { refundId: Number(ours.id) });
    return 'refund_duplicate';
  }

  /** What the database refuses about a refund: more than the payment has left, or a payment not captured. */
  const overCaptured = (err) => err?.constraint === 'refunds_within_captured' || err?.constraint === 'refunds_payment_captured';

  /** The gateway's id on our refund, once, and only if no other refund of this business has it. */
  async function noteGatewayId(q, refundId, gatewayRefundId) {
    if (!isGatewayId(gatewayRefundId)) return;
    await q.query(
      `UPDATE refunds SET gateway_refund_id = $3 WHERE tenant_id = $1 AND id = $2 AND gateway_refund_id IS NULL
         AND NOT EXISTS (SELECT 1 FROM refunds WHERE tenant_id = $1 AND gateway_refund_id = $3)`,
      [tenantId(), refundId, gatewayRefundId],
    );
  }

  /** Why what the gateway says it refunded is not our refund, or null when it is. A report without an amount names none. */
  function differs(ours, reported) {
    const got = paiseOf(reported?.amountPaise);
    return got !== null && got !== undefined && got !== Number(ours.amount_paise) ? 'amount' : null;
  }

  /**
   * The gateway reported a refund of ours that doesn't fit it (atk-money-3, atk-money-4). Nothing is recorded as refunded:
   * the refund keeps its amount held (a requested one) or stays failed, keeps the gateway's id, is no longer asked about by
   * the sweep, and ops get a refund_mismatch gap with both amounts and an alert, to settle it with the gateway.
   */
  async function mismatch(ours, reported, reason) {
    await db.tx(async (t) => {
      const order = await lockOrder(t, ours.order_id);
      await noteGatewayId(t, ours.id, reported?.id);
      await t.query('UPDATE refunds SET error_code = $3 WHERE tenant_id = $1 AND id = $2 AND status <> $4', [tenantId(), ours.id, GATEWAY_MISMATCH, 'processed']);
      const details = { reason, refundId: Number(ours.id), gatewayRefund: isGatewayId(reported?.id) ? reported.id : null, oursPaise: Number(ours.amount_paise), gatewayPaise: paiseOf(reported?.amountPaise) ?? 0 };
      await writeGap(t, { kind: 'refund_mismatch', ref: `refund:${ours.id}`, details });
      await raiseAlert(t, {
        kind: 'refund.mismatch', audience: 'ops', severity: 'critical', target: `order:${order.id}`, dedupeKey: `refund-mismatch:${ours.id}`,
        message: `The gateway reported a refund on order ${order.order_number} that does not match ours (${rupees(ours.amount_paise)}). Nothing was recorded as refunded: check it with the gateway.`,
      });
    });
    log.warn('refunds.gateway_mismatch', { refundId: Number(ours.id), reason });
    return 'refund_mismatch';
  }

  async function recordOutside(paymentId, entity) {
    try {
      await db.tx(async (t) => {
        const [payment] = await t.query('SELECT order_id, mode, purpose FROM payments WHERE tenant_id = $1 AND id = $2', [tenantId(), paymentId]);
        await lockOrder(t, payment.order_id);
        const [row] = await t.query(
          `INSERT INTO refunds (tenant_id, order_id, payment_id, amount_paise, method, reason, requested_by, idempotency_key, gateway_refund_id, reversal_status)
           VALUES ($1, $2, $3, $4, 'gateway', 'Refunded at the gateway', 'webhook:razorpay', $5, $6, $7) ON CONFLICT DO NOTHING RETURNING id`,
          [tenantId(), payment.order_id, paymentId, entity.amountPaise, `gw-${entity.id}`.slice(0, 80), entity.id, reversalOf(payment)],
        );
        if (row) await markProcessed(t, row.id, { gatewayRefundId: entity.id, actor: 'webhook:razorpay' });
      });
    } catch (err) {
      if (!overCaptured(err)) throw err;
      await writeGap(db, { kind: 'refund_mismatch', ref: `payment:${paymentId}`, details: { gatewayRefund: entity.id, amountPaise: entity.amountPaise } });
      return 'refund_mismatch';
    }
    await readReversal(paymentId);
    kick();
    return 'processed';
  }

  /** order.cancelled (9.9, 9.17). */
  async function onCancelled(orderId) {
    const [order] = await db.query('SELECT id, order_number, flow, cancel_reason, paid_paise, refunded_paise FROM orders WHERE tenant_id = $1 AND id = $2', [tenantId(), orderId]);
    if (!order || order.flow !== 'checkout') return;
    const due = Number(order.paid_paise) - Number(order.refunded_paise);
    if (due <= 0) return;
    if (order.cancel_reason !== 'shopper') {
      await raiseAlert(db, { kind: 'refund.due', severity: 'warning', message: `Order ${order.order_number} was cancelled after it was paid. Refund ${rupees(due)} to the shopper from the order.`, target: `order:${order.id}`, dedupeKey: `refund-due:${order.id}` });
      return;
    }
    // The shopper cancelled before shipment: what they paid online goes back by the way they paid.
    const online = await db.query(`SELECT id, amount_paise FROM payments WHERE tenant_id = $1 AND order_id = $2 AND status = 'captured' AND provider <> 'cod' ORDER BY id`, [tenantId(), order.id]);
    for (const p of online) {
      const [{ used }] = await db.query(`SELECT COALESCE(sum(amount_paise), 0) AS used FROM refunds WHERE tenant_id = $1 AND payment_id = $2 AND (status <> 'failed' OR error_code = $3)`, [tenantId(), p.id, RETRYING]);
      const left = Number(p.amount_paise) - Number(used);
      if (left <= 0) continue;
      try {
        await create(order.id, { amountPaise: left, reason: 'Cancelled by the shopper before shipment', paymentId: Number(p.id), idempotencyKey: `cancel-o${order.id}-p${p.id}`, actor: 'job:refund-on-cancel' });
      } catch (err) {
        // Another refund took what was left in the meantime: nothing more to give back from this payment.
        if (err instanceof ApiError && ['validation_failed', 'conflict'].includes(err.code)) continue;
        throw err;
      }
    }
  }

  /**
   * Refunds whose gateway answer was lost, looked up again by their own key and note, or by the gateway's id when it is
   * known: every 2 minutes in the first hour, every 30 minutes in the first day, then every 6 hours up to 30 days.
   */
  async function sweep({ limit = 100 } = {}) {
    const due = await platformDb.query(
      `SELECT tenant_id, id FROM refunds WHERE method = 'gateway' AND ((status = 'requested' AND error_code <> $3) OR (status = 'failed' AND error_code = $1))
         AND updated_at < now() - CASE WHEN created_at > now() - interval '1 hour' THEN interval '2 minutes'
                                        WHEN created_at > now() - interval '1 day' THEN interval '30 minutes' ELSE interval '6 hours' END
         AND created_at > now() - interval '30 days' ORDER BY updated_at LIMIT $2`,
      [RETRYING, limit, GATEWAY_MISMATCH],
    );
    const results = [];
    for (const { tenant_id: tid, id } of due) {
      try {
        const row = await withTenant(tid, async () => {
          await db.query('UPDATE refunds SET error_code = error_code WHERE tenant_id = $1 AND id = $2', [tenantId(), id]);
          return submit(Number(id), 'job:refund-check');
        });
        results.push({ tenantId: tid, refundId: Number(id), status: row?.status ?? null });
      } catch (err) {
        reportError(err, { msg: 'refunds.sweep_failed', tenantId: tid, refundId: Number(id) });
      }
    }
    return results;
  }

  async function forOrder(orderId) {
    const [order] = await db.query('SELECT id FROM orders WHERE tenant_id = $1 AND id = $2', [tenantId(), orderId]);
    if (!order) return null;
    const rows = await db.query('SELECT * FROM refunds WHERE tenant_id = $1 AND order_id = $2 ORDER BY id', [tenantId(), orderId]);
    return { items: rows.map(toRefund) };
  }

  async function get(refundId) {
    const [row] = await db.query('SELECT * FROM refunds WHERE tenant_id = $1 AND id = $2', [tenantId(), refundId]);
    return row ? toRefund(row) : null;
  }

  return { create, createByOwner, retry, submit, applyGatewayRefund, onCancelled, sweep, forOrder, get, markProcessed, markFailed };
}
