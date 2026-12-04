import { ProviderError } from '../../adapters/http.js';
import { STORE_LIMITS } from '../../contracts/orders.js';
import { log, reportError } from '../../platform/log.js';
import { tenantId, withTenant } from '../../tenancy.js';
import { PaymentError, feeReported, raiseAlert, writeGap } from './util.js';

/**
 * Payments that got stuck between states, found and put right (PRD 9.7).
 *
 *   pendingCheck()  every couple of minutes: a payment still not captured 15 minutes after its gateway order was made is
 *                   looked up at the gateway, and what the gateway says is applied exactly as a webhook would be (S-26). It
 *                   is asked again every 90 s for the first hour, every 30 min for the first day, then every 6 h for a week:
 *                   a payment that arrives after the hold ran out is still found. Managed transfers still to be sent are
 *                   sent (a payment captured without its fee is read again for it first, R10-PAY M2), and the transfer of a
 *                   managed refund still waiting for its reversal is read back from Route (R10-PAY M7), on the same backoff
 *                   as the refund sweep for 30 days.
 *   daily()         once a day, per business: every payment captured in the last three days is matched with the gateway
 *                   (amount, refunds and the gateway fee: one still unknown is filled in, one that differs is a gap), Route
 *                   transfers that never arrived or failed are flagged, statement lines that are
 *                   missing are written, and refunds or reversals stuck for over a day are flagged. What can't be put right
 *                   is written to reconciliation_gaps for the Platform Console.
 */
const RANK = Object.freeze({ captured: 3, authorized: 2, failed: 1 });

export function createReconcile(ctx, service) {
  const { db } = ctx;
  const platformDb = db.platform ?? db;

  /** Asks the gateway about one payment of the current business and applies the answer. -> the outcome */
  async function checkPayment(paymentId) {
    const [row] = await db.query('SELECT * FROM payments WHERE tenant_id = $1 AND id = $2', [tenantId(), paymentId]);
    if (!row?.gateway_order_id) return 'unknown_order';
    // Marks the check, so the next one waits its turn whatever the gateway answers.
    await db.query('UPDATE payments SET updated_at = now() WHERE tenant_id = $1 AND id = $2', [tenantId(), row.id]);
    let creds;
    let found;
    try {
      creds = await service.settings.credentials(row.mode, { accountRef: row.account_ref });
      found = await creds.adapter.orderPayments(creds.account, row.gateway_order_id);
    } catch (err) {
      if (!(err instanceof ProviderError) && !(err instanceof PaymentError)) throw err;
      log.warn('payments.check_failed', { paymentId: Number(row.id), kind: err.kind ?? err.reason ?? err.code });
      return 'unanswered';
    }
    const ranked = (found ?? []).filter((p) => Object.hasOwn(RANK, p?.status)).sort((a, b) => RANK[b.status] - RANK[a.status]);
    if (!ranked.length) return 'nothing';
    const best = await service.applyGatewayPayment({ paymentId: row.id, gp: ranked[0], actor: 'job:payment-check' });
    // A second captured payment on one gateway order is money taken twice: applying it flags it.
    for (const extra of ranked.slice(1).filter((p) => p.status === 'captured')) await service.applyGatewayPayment({ paymentId: row.id, gp: extra, actor: 'job:payment-check' });
    return best.outcome;
  }

  async function pendingCheck({ limit = 100 } = {}) {
    const due = await platformDb.query(
      `SELECT p.tenant_id, p.id FROM payments p JOIN orders o ON o.tenant_id = p.tenant_id AND o.id = p.order_id
       WHERE p.provider = 'razorpay' AND p.status IN ('created', 'authorized', 'failed') AND p.gateway_order_id IS NOT NULL AND NOT p.needs_review
         AND o.payment_status = 'unpaid'
         AND p.created_at < now() - make_interval(mins => $1) AND p.created_at > now() - interval '7 days'
         AND p.updated_at < now() - CASE WHEN p.created_at > now() - interval '1 hour' THEN interval '90 seconds'
                                         WHEN p.created_at > now() - interval '1 day' THEN interval '30 minutes' ELSE interval '6 hours' END
       ORDER BY p.updated_at LIMIT $2`,
      [STORE_LIMITS.pendingCheckAfterMinutes, limit],
    );
    const results = [];
    for (const { tenant_id: tid, id } of due) {
      try {
        results.push({ tenantId: tid, paymentId: Number(id), outcome: await withTenant(tid, () => checkPayment(Number(id))) });
      } catch (err) {
        reportError(err, { msg: 'payments.check_failed', tenantId: tid, paymentId: Number(id) });
      }
    }
    // Managed payments captured but with no Route transfer yet (its answer was lost, or Route was down), and courier
    // charges still to be taken from a payout: sent again, a couple of minutes apart. A transfer the seller's balance kept
    // back whole (withheld, M-4) has nothing to send.
    const untransferred = await platformDb.query(
      `SELECT tenant_id, id, order_id FROM payments WHERE mode = 'managed' AND status = 'captured' AND purpose <> 'duplicate' AND transfer_id IS NULL AND NOT needs_review AND transfer_status <> 'withheld'
         AND gateway_payment_id IS NOT NULL AND updated_at < now() - interval '2 minutes' AND captured_at > now() - interval '7 days' ORDER BY updated_at LIMIT $1`,
      [limit],
    );
    for (const { tenant_id: tid, id } of untransferred) {
      try {
        await withTenant(tid, async () => {
          await db.query('UPDATE payments SET updated_at = now() WHERE tenant_id = $1 AND id = $2', [tenantId(), id]);
          const row = await service.sendTransfer(Number(id));
          results.push({ tenantId: tid, paymentId: Number(id), outcome: row?.transfer_id ? 'transferred' : 'untransferred' });
        });
      } catch (err) {
        reportError(err, { msg: 'payments.transfer_failed', tenantId: tid, paymentId: Number(id) });
      }
    }
    // Managed refunds processed without their reversal in hand: Route's transfer is read back for what it took (R10-PAY M7).
    const unreversed = await platformDb.query(
      `SELECT r.tenant_id, r.id, r.payment_id FROM refunds r JOIN payments p ON p.tenant_id = r.tenant_id AND p.id = r.payment_id
       WHERE r.method = 'gateway' AND r.status = 'processed' AND r.reversal_status = 'pending' AND p.mode = 'managed' AND p.transfer_id IS NOT NULL
         AND r.created_at > now() - interval '30 days'
         AND r.updated_at < now() - CASE WHEN r.created_at > now() - interval '1 hour' THEN interval '2 minutes'
                                         WHEN r.created_at > now() - interval '1 day' THEN interval '30 minutes' ELSE interval '6 hours' END
       ORDER BY r.updated_at LIMIT $1`,
      [limit],
    );
    for (const { tenant_id: tid, id, payment_id: paymentId } of unreversed) {
      try {
        await withTenant(tid, async () => {
          await db.query('UPDATE refunds SET updated_at = now() WHERE tenant_id = $1 AND id = $2', [tenantId(), id]);
          const outcome = await service.syncReversal(Number(paymentId));
          results.push({ tenantId: tid, paymentId: Number(paymentId), outcome: outcome ?? 'unread' });
        });
      } catch (err) {
        reportError(err, { msg: 'payments.reversal_check_failed', tenantId: tid, refundId: Number(id) });
      }
    }
    const untaken = await platformDb.query(
      // A charge with a transferred managed payment to take it from, or with no managed payment at all (cash on delivery):
      // takeShipping takes the first, and posts the second to the seller balance (COD, managed payments; R7-MONEY-4b) or
      // makes it a gap for ops (M-7). One already on the balance is done.
      `SELECT DISTINCT l.tenant_id, l.order_id FROM settlement_lines l
       LEFT JOIN shipping_settings s ON s.tenant_id = l.tenant_id
       WHERE l.kind = 'shipping_charge' AND COALESCE(s.charge_billing, 'payout') = 'payout' AND l.occurred_at > now() - interval '7 days' AND l.occurred_at < now() - interval '2 minutes'
         AND NOT EXISTS (SELECT 1 FROM settlement_lines r WHERE r.tenant_id = l.tenant_id AND r.kind = 'transfer_reversal' AND r.ref = l.ref)
         AND NOT EXISTS (SELECT 1 FROM seller_balance_entries b WHERE b.tenant_id = l.tenant_id AND b.kind = 'cod_courier_charge' AND b.ref = l.ref)
         AND (EXISTS (SELECT 1 FROM payments p WHERE p.tenant_id = l.tenant_id AND p.order_id = l.order_id AND p.mode = 'managed' AND p.status = 'captured' AND p.transfer_id IS NOT NULL)
           OR NOT EXISTS (SELECT 1 FROM payments p WHERE p.tenant_id = l.tenant_id AND p.order_id = l.order_id AND p.mode = 'managed' AND p.status = 'captured'))
       LIMIT $1`,
      [limit],
    );
    for (const { tenant_id: tid, order_id: orderId } of untaken) {
      try {
        await withTenant(tid, () => service.takeShipping(orderId));
      } catch (err) {
        reportError(err, { msg: 'payments.shipping_take_failed', tenantId: tid, orderId });
      }
    }
    return results;
  }

  /** The daily match for the current business. -> { checked, gaps, repaired } */
  async function reconcileBusiness() {
    let gaps = 0;
    let repaired = 0;
    let checked = 0;
    const gap = async (entry) => {
      if (await writeGap(db, entry)) gaps++;
    };

    // Captured here and captured there, for the same amount, with the same refunds.
    const captured = await db.query(
      `SELECT * FROM payments WHERE tenant_id = $1 AND provider = 'razorpay' AND status = 'captured' AND captured_at > now() - interval '3 days' ORDER BY id LIMIT 500`,
      [tenantId()],
    );
    for (const row of captured) {
      checked++;
      let gp;
      try {
        const creds = await service.settings.credentials(row.mode, { accountRef: row.account_ref });
        gp = await creds.adapter.fetchPayment(creds.account, row.gateway_payment_id);
      } catch (err) {
        if (err instanceof ProviderError && err.delivery === 'none' && err.kind === 'rejected') {
          await gap({ kind: 'payment_missing', ref: `payment:${row.id}`, details: { status: err.status } });
        } else if (!(err instanceof ProviderError) && !(err instanceof PaymentError)) throw err;
        continue;
      }
      if (gp.amountPaise !== Number(row.amount_paise) || !['captured', 'refunded'].includes(gp.status)) {
        await gap({ kind: 'amount_mismatch', ref: `payment:${row.id}`, details: { expectedPaise: Number(row.amount_paise), gatewayPaise: Number(gp.amountPaise) || 0, gatewayStatus: String(gp.status ?? '').slice(0, 20) } });
      } else if (Number(gp.amountRefundedPaise ?? 0) !== Number(row.refunded_paise)) {
        await gap({ kind: 'refund_mismatch', ref: `payment:${row.id}`, details: { oursPaise: Number(row.refunded_paise), gatewayPaise: Number(gp.amountRefundedPaise) || 0 } });
      }
      // The gateway's fee (R10-PAY M2): one captured without it is filled in now once reported (a managed fee of 0 is not
      // reported, feeReported); one recorded that differs from what the gateway says is a gap.
      if (row.fee_unknown) {
        if (feeReported(gp, row.mode)) {
          await service.applyFee(Number(row.id), gp);
          repaired++;
        }
      } else if (gp.feePaise !== null && gp.feePaise !== undefined) {
        if (Number(gp.feePaise) !== Number(row.fee_paise) + Number(row.fee_tax_paise)) {
          await gap({ kind: 'amount_mismatch', ref: `payment:${row.id}`, details: { reason: 'fee', oursPaise: Number(row.fee_paise) + Number(row.fee_tax_paise), gatewayPaise: Number(gp.feePaise) } });
        }
      }
    }

    // Statement lines a capture should have written: written now (they are keyed, so this is harmless).
    const missing = await db.query(
      `SELECT p.* FROM payments p WHERE p.tenant_id = $1 AND p.status = 'captured' AND p.purpose <> 'duplicate'
         AND NOT EXISTS (SELECT 1 FROM settlement_lines l WHERE l.tenant_id = p.tenant_id AND l.kind = 'sale' AND l.ref = 'payment:' || p.id)
       ORDER BY p.id LIMIT 500`,
      [tenantId()],
    );
    for (const row of missing) {
      await db.tx((t) => service.writeCaptureLines(t, row));
      repaired++;
    }

    // Route: a captured payment whose transfer never reached the seller in a day, or failed.
    const transfers = await db.query(
      `SELECT id, transfer_status FROM payments WHERE tenant_id = $1 AND mode = 'managed' AND status = 'captured' AND purpose <> 'duplicate'
         AND (transfer_status = 'failed' OR (transfer_status IN ('none', 'created') AND captured_at < now() - interval '1 day'))
       ORDER BY id LIMIT 500`,
      [tenantId()],
    );
    for (const row of transfers) {
      await gap({ kind: row.transfer_status === 'failed' ? 'transfer_failed' : 'transfer_missing', ref: `payment:${row.id}`, details: { transfer: row.transfer_status } });
    }

    // Refunds still with the gateway after a day, and managed refunds whose transfer was not taken back. One to recover
    // from the seller whose shortfall is on the seller's balance (M-4) is being recovered from its payouts: not a gap.
    const refunds = await db.query(
      `SELECT r.id, r.status, r.reversal_status FROM refunds r WHERE r.tenant_id = $1 AND r.created_at < now() - interval '1 day' AND r.created_at > now() - interval '30 days'
         AND (r.status = 'requested' OR (r.status = 'processed' AND (r.reversal_status IN ('pending', 'failed')
           OR (r.reversal_status = 'recover' AND NOT EXISTS (SELECT 1 FROM seller_balance_entries e WHERE e.tenant_id = r.tenant_id AND e.kind = 'refund_shortfall' AND e.ref = 'refund:' || r.id)))))
       ORDER BY r.id LIMIT 500`,
      [tenantId()],
    );
    for (const row of refunds) await gap({ kind: 'refund_mismatch', ref: `refund:${row.id}`, details: { status: row.status, reversal: row.reversal_status } });

    if (gaps) {
      await raiseAlert(db, { kind: 'payment.reconciliation', audience: 'ops', severity: 'warning', message: `The daily payment match found ${gaps} thing${gaps === 1 ? '' : 's'} to check.`, target: 'reconciliation', dedupeKey: `reconcile:${new Date().toISOString().slice(0, 10)}` });
    }
    return { checked, gaps, repaired };
  }

  async function daily() {
    const businesses = await platformDb.query(
      `SELECT DISTINCT tenant_id FROM payments WHERE provider IN ('razorpay', 'cod') AND status = 'captured' AND (captured_at > now() - interval '3 days' OR (mode = 'managed' AND transfer_status IN ('none', 'created', 'failed')))
       UNION SELECT DISTINCT tenant_id FROM refunds WHERE created_at > now() - interval '30 days' AND (status = 'requested' OR reversal_status IN ('pending', 'failed', 'recover'))`,
    );
    const results = [];
    for (const { tenant_id: tid } of businesses) {
      try {
        results.push({ tenantId: tid, ...(await withTenant(tid, reconcileBusiness)) });
      } catch (err) {
        reportError(err, { msg: 'payments.reconcile_failed', tenantId: tid });
      }
    }
    return results;
  }

  return { checkPayment, pendingCheck, reconcileBusiness, daily };
}
