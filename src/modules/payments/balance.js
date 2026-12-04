import { tenantId } from '../../tenancy.js';
import { pageOfFetched, readCursor } from '../admin-api/paging.js';
import { writeAudit } from '../audit/index.js';
import { raiseAlert, rupees } from './util.js';

/**
 * The seller's balance with Bhava in managed mode (M-4, user decision 2026-11-30). Bhava's gateway account takes the
 * shopper's money and sends the seller its share by Route transfer; a refund gives the shopper back from Bhava's account,
 * and the reversal of the seller's transfer can bring back less (the gateway fee Bhava kept, a courier charge already
 * taken, a transfer already settled). That shortfall is a debit here, and the seller's next transfers are cut by what is
 * owed before they are sent (payments.sendTransfer).
 *
 * Tables: seller_balance_entries (the append-only ledger) and seller_balances (the running balance), both written only by
 * the database function post_seller_balance (migration 1009). amount_paise is from the seller's side: negative is owed to
 * Bhava, positive is in the seller's favour. Every movement is unique per (kind, ref), so posting it again moves nothing.
 *
 * Lock order: the order, then the payment, then the refund, then the balance (lockBalance / postBalance), as everywhere
 * else in payments and refunds.
 *
 * Another debt is posted the same way: a new kind in the list (migrations 1009, 1039) and a call to postBalance; the
 * transfers take it like any other. cod_courier_charge (R7-MONEY-4b, provisional): a courier charge on Bhava's account for
 * a cash-on-delivery order, which has no transfer to come off (payments.takeShipping).
 */
export const BALANCE_KINDS = Object.freeze(['refund_shortfall', 'late_reversal', 'transfer_deduction', 'cod_courier_charge']);

/** Route moves at least a rupee: a transfer cut below that is either nothing or a rupee. */
export const MIN_TRANSFER_PAISE = 100;

/** Inside the caller's transaction: the business's balance, its row locked until the transaction ends. -> paise */
export async function lockBalance(t) {
  const [row] = await t.query('SELECT lock_seller_balance() AS balance');
  return Number(row.balance);
}

/**
 * Inside the caller's transaction: one movement of the balance, its ledger row and the running balance together, and an
 * audit row for a new one. The same (kind, ref) again moves nothing. -> { entryId, created, balancePaise }
 */
export async function postBalance(t, { kind, amountPaise, ref, orderId = null, paymentId = null, details = {}, actor = 'system' }) {
  if (!BALANCE_KINDS.includes(kind)) throw new Error(`Unknown seller balance kind "${kind}"`);
  const amount = Number(amountPaise);
  if (!Number.isSafeInteger(amount) || amount === 0) throw new Error('A seller balance movement is a whole, non-zero number of paise');
  const [row] = await t.query(
    'SELECT entry_id, created, balance_after FROM post_seller_balance($1, $2::bigint, $3, $4::integer, $5::bigint, $6::jsonb, $7)',
    [kind, amount, ref, orderId === null ? null : Number(orderId), paymentId === null ? null : Number(paymentId), JSON.stringify(details), String(actor).slice(0, 80)],
  );
  const posted = { entryId: Number(row.entry_id), created: Boolean(row.created), balancePaise: Number(row.balance_after) };
  if (posted.created) {
    await writeAudit(t, { actor, action: `seller_balance.${kind}`, target: ref, details: { entryId: posted.entryId, amountPaise: amount, balancePaise: posted.balancePaise, ...(orderId ? { orderId: Number(orderId) } : {}) } });
    // Bhava holds money of the seller's (a reversal arrived after the debt it explains was already paid off): a person pays it.
    if (amount > 0 && posted.balancePaise > 0) {
      await raiseAlert(t, {
        kind: 'payment.seller_credit', audience: 'ops', severity: 'warning', target: ref, dedupeKey: `seller-credit:${posted.entryId}`,
        message: `Bhava now holds ${rupees(posted.balancePaise)} for this seller on its balance. Pay it to the seller's account by hand.`,
      });
    }
  }
  return posted;
}

/**
 * Inside the caller's transaction, with the order, payment and refund locked: what a processed managed refund leaves the
 * seller owing, once the reversal of its transfer is known. 'reversed': the refund less what the reversal brought back.
 * 'recover': nothing could be taken back from the transfer (it had settled, was kept back whole for the balance, or had
 * nothing left), so the whole refund. A refund still waiting for its reversal ('pending') posts nothing yet: Route's
 * transfer.reversed finishes it (payments.applyTransfer). -> the posting, or null
 */
export async function postRefundShortfall(t, { refund, payment, actor = 'system' }) {
  if (payment.mode !== 'managed' || payment.purpose === 'duplicate' || refund.status !== 'processed') return null;
  const amount = Number(refund.amount_paise);
  let back;
  if (refund.reversal_status === 'reversed') back = Number(refund.reversal_paise);
  else if (refund.reversal_status === 'recover') back = 0;
  else return null;
  const owed = amount - back;
  if (owed <= 0) return null;
  return postBalance(t, {
    kind: 'refund_shortfall', amountPaise: -owed, ref: `refund:${refund.id}`, orderId: refund.order_id, paymentId: payment.id, actor,
    details: { refundPaise: amount, reversedPaise: back, reversal: refund.reversal_status },
  });
}

/**
 * Inside the caller's transaction: a reversal Route reported for a refund whose shortfall was already written as the whole
 * refund ('recover'): what came back is credited, so the balance owes only what is still missing. -> the posting, or null
 */
export async function postLateReversal(t, { refund, payment, reversedPaise, actor = 'system' }) {
  const back = Number(reversedPaise);
  if (!(back > 0) || payment.mode !== 'managed' || refund.status !== 'processed') return null;
  const [written] = await t.query(`SELECT 1 FROM seller_balance_entries WHERE tenant_id = $1 AND kind = 'refund_shortfall' AND ref = $2`, [tenantId(), `refund:${refund.id}`]);
  if (!written) return null;
  return postBalance(t, { kind: 'late_reversal', amountPaise: back, ref: `refund:${refund.id}`, orderId: refund.order_id, paymentId: payment.id, actor, details: { reversedPaise: back } });
}

/**
 * Inside the caller's transaction, with the order and the payment locked, before the gateway is first asked for the
 * transfer: what the seller owes is kept back from this transfer, once. A cut that would leave less than Route's least
 * transfer leaves exactly that instead, and the rest stays owed. -> { deductedPaise, transferPaise }
 */
export async function deductFromTransfer(t, { payment, actor = 'system' }) {
  const net = Number(payment.transfer_paise);
  const balance = await lockBalance(t);
  const owed = Math.max(0, -balance);
  let take = Math.min(owed, net);
  if (net - take > 0 && net - take < MIN_TRANSFER_PAISE) take = Math.max(0, net - MIN_TRANSFER_PAISE);
  if (take > 0) {
    await postBalance(t, {
      kind: 'transfer_deduction', amountPaise: take, ref: `payment:${payment.id}`, orderId: payment.order_id, paymentId: payment.id, actor,
      details: { transferBeforePaise: net, transferPaise: net - take, owedBeforePaise: owed },
    });
  }
  return { deductedPaise: take, transferPaise: net - take };
}

const toEntry = (row) => ({
  id: Number(row.id), kind: row.kind, amountPaise: Number(row.amount_paise), balanceAfterPaise: Number(row.balance_after_paise), ref: row.ref,
  orderId: row.order_id === null ? null : Number(row.order_id), orderNumber: row.order_number ?? null, at: row.created_at,
});

/** A signed balance (negative: owed by the seller) as the contract writes it: an amount and who it is owed to. */
const owed = (paise) => ({ amountPaise: Math.abs(paise), owedTo: paise < 0 ? 'bhava' : 'business' });

/** A ledger row as the seller API answers it (SellerBalanceEntry): a debit or a credit, never a negative amount. */
const toApiEntry = ({ amountPaise, balanceAfterPaise, ...entry }) => ({
  ...entry, creditPaise: Math.max(0, amountPaise), debitPaise: Math.max(0, -amountPaise), balanceAfter: owed(balanceAfterPaise),
});

/** The balance as the seller's console and Bhava's team read it, newest movement first. */
export function createBalance({ db }) {
  return {
    async view({ cursor, limit = 25 } = {}, runner = db) {
      const after = cursor ? readCursor(cursor, (key) => key.length === 1 && Number.isSafeInteger(key[0]) && key[0] > 0)[0] : null;
      const [row] = await runner.query('SELECT balance_paise FROM seller_balances WHERE tenant_id = $1', [tenantId()]);
      const balance = Number(row?.balance_paise ?? 0);
      const rows = await runner.query(
        `SELECT e.*, o.order_number FROM seller_balance_entries e LEFT JOIN orders o ON o.tenant_id = e.tenant_id AND o.id = e.order_id
         WHERE e.tenant_id = $1 AND ($2::bigint IS NULL OR e.id < $2) ORDER BY e.id DESC LIMIT $3`,
        [tenantId(), after, limit + 1],
      );
      const page = pageOfFetched(rows, limit, (r) => [Number(r.id)]);
      return { balance: owed(balance), owedPaise: Math.max(0, -balance), heldPaise: Math.max(0, balance), items: page.items.map((r) => toApiEntry(toEntry(r))), nextCursor: page.nextCursor };
    },
  };
}

/**
 * The balance over a period [start, end), from the ledger alone: what it was when the period began, each movement in it,
 * and what it was when it ended (the settlement statements show exactly this; M-4 follow-up R9-M4-F1). A movement belongs
 * to the period by its place in the ledger: the period ends after the last row written before `end`, so every row is in
 * exactly one period, even when two writers' created_at times cross a boundary out of ledger order, and the closing figure
 * is always the opening figure plus the movements. -> { openingPaise, closingPaise, movementsPaise, movements }
 */
export async function balanceOver(runner, { start, end }) {
  const rows = await runner.query(
    `WITH cut AS (
       SELECT COALESCE(max(id) FILTER (WHERE created_at < $2::timestamptz), 0) AS a, COALESCE(max(id) FILTER (WHERE created_at < $3::timestamptz), 0) AS b
       FROM seller_balance_entries WHERE tenant_id = $1
     )
     SELECT e.id, e.kind, e.amount_paise, e.balance_after_paise, e.ref, e.order_id, e.created_at, o.order_number, e.id <= cut.a AS before
     FROM seller_balance_entries e CROSS JOIN cut LEFT JOIN orders o ON o.tenant_id = e.tenant_id AND o.id = e.order_id
     WHERE e.tenant_id = $1 AND e.id >= cut.a AND e.id <= cut.b AND e.id > 0
     ORDER BY e.id`,
    [tenantId(), start, end],
  );
  const opening = rows.find((r) => r.before);
  const movements = rows.filter((r) => !r.before).map(toEntry);
  const openingPaise = opening ? Number(opening.balance_after_paise) : 0;
  const movementsPaise = movements.reduce((sum, m) => sum + m.amountPaise, 0);
  const closingPaise = movements.length ? movements.at(-1).balanceAfterPaise : openingPaise;
  // The ledger is a running sum written under one lock (post_seller_balance): anything else is a broken ledger, never shown.
  if (closingPaise !== openingPaise + movementsPaise) throw new Error('The seller balance ledger does not add up for this period');
  return { openingPaise, closingPaise, movementsPaise, movements };
}

/** A period's movements as a settlement statement keeps them (settlement_statements.balance_movements). */
export const statementMovements = (movements) => movements.map((m) => ({
  id: m.id, kind: m.kind, amountPaise: m.amountPaise, balanceAfterPaise: m.balanceAfterPaise, ref: m.ref, orderNumber: m.orderNumber, at: new Date(m.at).toISOString(),
}));

/** A statement's movements as the seller API returns them (SettlementStatement.balanceMovements). */
export const toStatementMovement = (m) => ({
  kind: m.kind, amountPaise: Number(m.amountPaise), balanceAfterPaise: Number(m.balanceAfterPaise), orderNumber: m.orderNumber ?? null, at: new Date(m.at).toISOString(),
});

/** What each movement is called on the seller's statement files (the console's own labels: orders/shared/labels.js BALANCE). */
export const BALANCE_LABELS = Object.freeze({
  refund_shortfall: 'Refund not covered by your transfer', late_reversal: 'Refund covered by your transfer later', transfer_deduction: 'Kept back from a payout',
  cod_courier_charge: 'Courier charge on a cash-on-delivery order',
});
