import { usageMonthOf } from '../../contracts/billing.js';
import { tenantId } from '../../tenancy.js';
import { balanceOver, statementMovements } from '../payments/balance.js';
import { monthBounds } from './meter.js';

/**
 * One month of a business's settlement statement (PRD 5.12, F-83, F-113), worked out in one place for both of its writers:
 * billing's monthly job (billing/statements.js build) and the usage track's (usage/statements.js run, with its files and
 * the transfer-by-transfer reconciliation). Whichever writes the row, it says the same (R10-STMT follow-up).
 *
 *   monthLines     every settlement line of the month (India's calendar month), with the payment it belongs to
 *   monthFigures   the month's sales, refunds, gateway fees, shipping and payouts from those lines
 *   monthStatement both, with the balance from the seller balance's ledger (payments/balance.js balanceOver), as the
 *                  settlement_statements columns
 *
 * Only Bhava's default path counts: a sale, fee, refund or payout of a payment on the seller's own gateway account (or cash
 * on delivery) is not money that passed through Bhava, whatever the business's settings say today; shipping_charge lines
 * exist only for Bhava's courier account. Courier charges billed on Bhava's invoice (shipping_settings.charge_billing
 * 'monthly', 9.10) are counted as shipments but not as shipping taken at payout.
 *
 * Each column is what happened in the month, never netted against another month: a refund is in the month it was paid, and
 * a reversal of one of the month's own transfers comes off the month's payouts. A reversal of an EARLIER month's payout (a
 * refund on the last day of a month, Route's reversal the next day) is not set against this month's payouts (PROVISIONAL,
 * R10-STMT2 decision 2026-12-04): it is its own line, "reversal of an earlier payout", with the month of the payout it takes
 * back (earlierReversals), and it still counts in what the month paid out in all (netPaidOutPaise = payouts less those
 * reversals, which the gateway's report says too), so it no longer makes the later statement a mismatch. It is kept in the
 * statement's payouts list marked reversalOf: <YYYY-MM> (splitPayouts reads it back). What the seller owes is never worked
 * out from these figures: it is the balance, from its ledger.
 */
const PAYMENT_ID = `(CASE WHEN l.ref ~ '^payment:[0-9]{1,18}$' THEN substring(l.ref from 9)::bigint ELSE r.payment_id END)`;
const REFUND_ID = `(CASE WHEN l.ref ~ '^refund:[0-9]{1,18}$' THEN substring(l.ref from 8)::bigint END)`;
const CANCELLED = /^shipment:(\d{1,18}):cancelled$/;
const n = (v) => Number(v ?? 0);

/** Whether the business's courier charges are taken from the payout (else billed on Bhava's invoice). */
export const shippingOnPayout = (chargeBilling) => (chargeBilling ?? 'payout') === 'payout';

/** Every settlement line of the month, with the payment it belongs to (through its refund for a refund line). */
export async function monthLines(db, month) {
  const { start, end } = monthBounds(month);
  const rows = await db.query(
    `SELECT l.id, l.kind, l.amount_paise, l.ref, l.status, l.order_id, l.occurred_at, o.order_number, p.id AS payment_id, p.mode AS payment_mode, p.transfer_id, p.gateway_payment_id,
            p.fee_paise, p.fee_tax_paise,
            CASE WHEN l.kind = 'transfer_reversal' AND p.id IS NOT NULL
              THEN (SELECT min(x.occurred_at) FROM settlement_lines x WHERE x.tenant_id = l.tenant_id AND x.kind = 'transfer' AND x.ref = 'payment:' || p.id::text) END AS paid_out_at
     FROM settlement_lines l
     JOIN orders o ON o.tenant_id = l.tenant_id AND o.id = l.order_id
     LEFT JOIN refunds r ON r.tenant_id = l.tenant_id AND r.id = ${REFUND_ID}
     LEFT JOIN payments p ON p.tenant_id = l.tenant_id AND p.id = ${PAYMENT_ID}
     WHERE l.tenant_id = $1 AND l.occurred_at >= $2::timestamptz AND l.occurred_at < $3::timestamptz
     ORDER BY l.occurred_at, l.id`,
    [tenantId(), start, end],
  );
  return rows.map((r) => ({
    id: Number(r.id), kind: r.kind, amountPaise: n(r.amount_paise), ref: r.ref, status: r.status, orderId: r.order_id, orderNumber: r.order_number, at: r.occurred_at,
    paymentId: r.payment_id === null ? null : Number(r.payment_id), managed: r.payment_mode === 'managed', transferId: r.transfer_id ?? '', gatewayPaymentId: r.gateway_payment_id ?? '',
    feePaise: n(r.fee_paise) + n(r.fee_tax_paise), counted: false,
    // A reversal of a transfer paid out before this month: the month (India's) that payout was in.
    earlierPayoutMonth: r.paid_out_at && new Date(r.paid_out_at) < start ? usageMonthOf(r.paid_out_at).slice(0, 7) : null,
  }));
}

/** The month's figures, from its lines alone. Marks each line `counted`; returns the totals and what could not be placed. */
export function monthFigures(lines, { onPayout }) {
  const t = { sales: 0, refunds: 0, fees: 0, shippingCharges: 0, shippingCredits: 0, transfers: 0, reversals: 0, earlierReversals: 0 };
  const orders = new Set();
  const counts = { refunds: 0, shipments: 0, transfers: 0, reviewLines: 0 };
  const payouts = [];
  const earlierReversals = [];
  const unplaced = [];
  for (const l of lines) {
    l.counted = false;
    if (l.status === 'review') counts.reviewLines++;
    const paymentLine = ['sale', 'gateway_fee', 'gateway_fee_tax', 'refund', 'transfer', 'transfer_reversal'].includes(l.kind);
    if (paymentLine && !l.managed) continue; // the seller's own gateway, or cash: not money through Bhava
    l.counted = true;
    if (l.kind === 'sale') {
      t.sales += l.amountPaise;
      orders.add(l.orderId);
    } else if (l.kind === 'gateway_fee' || l.kind === 'gateway_fee_tax') t.fees -= l.amountPaise;
    else if (l.kind === 'refund') {
      t.refunds -= l.amountPaise;
      counts.refunds++;
    } else if (l.kind === 'transfer') {
      t.transfers += l.amountPaise;
      counts.transfers++;
      payouts.push({ transferId: l.transferId, amountPaise: l.amountPaise, at: new Date(l.at).toISOString(), paymentId: l.paymentId });
    } else if (l.kind === 'transfer_reversal' && l.earlierPayoutMonth) {
      t.earlierReversals -= l.amountPaise;
      earlierReversals.push({ transferId: l.transferId, amountPaise: -l.amountPaise, at: new Date(l.at).toISOString(), payoutMonth: l.earlierPayoutMonth, paymentId: l.paymentId });
    } else if (l.kind === 'transfer_reversal') t.reversals -= l.amountPaise;
    else if (l.kind === 'shipping_charge') {
      counts.shipments++;
      if (onPayout) t.shippingCharges -= l.amountPaise;
      else l.counted = false;
    } else if (l.kind === 'adjustment' && CANCELLED.test(l.ref)) {
      if (onPayout) t.shippingCredits += l.amountPaise;
      else l.counted = false;
    } else {
      l.counted = false;
      unplaced.push(l);
    }
  }
  // The columns are amounts that can't be negative (701). A courier credit larger than the month's charges, a fee credit, or
  // more of the month's own transfers reversed than paid out is returned beside them, for the reconciliation to show.
  const netPayouts = t.transfers - t.reversals;
  const shippingNet = t.shippingCharges - t.shippingCredits;
  return {
    t, orders: orders.size, counts, payouts, earlierReversals, unplaced,
    // All the month paid out to the seller: its payouts less the reversals of earlier payouts (may be below 0).
    netPaidOutPaise: netPayouts - t.earlierReversals, earlierReversalsPaise: t.earlierReversals,
    salesPaise: Math.max(0, t.sales), refundsPaise: Math.max(0, t.refunds), gatewayFeesPaise: Math.max(0, t.fees), shippingPaise: Math.max(0, shippingNet), payoutsPaise: Math.max(0, netPayouts),
    leftovers: { reversalsBeyondPayouts: Math.max(0, -netPayouts), shippingCreditBeyondCharges: Math.max(0, -shippingNet), feeCredit: Math.max(0, -t.fees) },
  };
}

/**
 * The month as a settlement_statements row says it: its lines, figures and balance, and `columns`, the values both writers
 * store (everything but the reconciliation). `chargeBilling` is shipping_settings.charge_billing.
 */
export async function monthStatement(db, month, { chargeBilling }) {
  const lines = await monthLines(db, month);
  const figures = monthFigures(lines, { onPayout: shippingOnPayout(chargeBilling) });
  const { start, end } = monthBounds(month);
  const balance = await balanceOver(db, { start, end });
  const columns = {
    openingBalancePaise: balance.openingPaise, salesPaise: figures.salesPaise, refundsPaise: figures.refundsPaise, gatewayFeesPaise: figures.gatewayFeesPaise,
    shippingPaise: figures.shippingPaise, payoutsPaise: figures.payoutsPaise, closingBalancePaise: balance.closingPaise, balanceMovementsPaise: balance.movementsPaise,
    balanceMovements: statementMovements(balance.movements),
    counts: { orders: figures.orders, refunds: figures.counts.refunds, shipments: figures.counts.shipments },
    payouts: [
      ...figures.payouts.map(({ transferId, amountPaise, at }) => ({ transferId, amountPaise, at })),
      ...figures.earlierReversals.map(({ transferId, amountPaise, at, payoutMonth }) => ({ transferId, amountPaise, at, reversalOf: payoutMonth })),
    ],
  };
  return { lines, figures, balance, columns };
}

/**
 * A statement's stored payouts list, read back: the month's payouts, and the reversals of earlier months' payouts (entries
 * marked reversalOf, the payout's month), each as its own line.
 */
export function splitPayouts(stored) {
  const all = Array.isArray(stored) ? stored : [];
  return {
    payouts: all.filter((p) => !p.reversalOf).map((p) => ({ transferId: String(p.transferId ?? ''), amountPaise: n(p.amountPaise), at: p.at })),
    earlierReversals: all.filter((p) => p.reversalOf).map((p) => ({ transferId: String(p.transferId ?? ''), amountPaise: n(p.amountPaise), at: p.at, payoutMonth: String(p.reversalOf) })),
  };
}

/** The INSERT both writers use: the month's columns, commission held at 0, and the writer's reconciliation. */
export const STATEMENT_INSERT = `INSERT INTO settlement_statements (tenant_id, month, opening_balance_paise, sales_paise, refunds_paise, gateway_fees_paise, shipping_paise, commission_paise, payouts_paise,
    closing_balance_paise, balance_movements_paise, balance_movements, counts, payouts, reconciliation, reconciliation_details)
  VALUES ($1, $2::date, $3, $4, $5, $6, $7, 0, $8, $9, $10, $11::jsonb, $12::jsonb, $13::jsonb, $14, $15::jsonb)`;

/** The parameters of STATEMENT_INSERT for this business. */
export const statementParams = (month, c, reconciliation, details) => [
  tenantId(), month, c.openingBalancePaise, c.salesPaise, c.refundsPaise, c.gatewayFeesPaise, c.shippingPaise, c.payoutsPaise, c.closingBalancePaise, c.balanceMovementsPaise,
  JSON.stringify(c.balanceMovements), JSON.stringify(c.counts), JSON.stringify(c.payouts), reconciliation, JSON.stringify(details),
];
