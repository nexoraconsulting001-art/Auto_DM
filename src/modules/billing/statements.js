import { ApiError } from '../../contracts/api/index.js';
import { usageMonthOf } from '../../contracts/billing.js';
import { reportError } from '../../platform/log.js';
import { tenantId, withTenant } from '../../tenancy.js';
import { toStatementMovement } from '../payments/balance.js';
import { createPassThrough } from '../usage/pass-through.js';
import { STATEMENT_INSERT, monthStatement, splitPayouts, statementParams } from '../usage/statement-month.js';
import { balanceOf } from './files.js';

/**
 * The monthly settlement statement (PRD 5.12, F-83, F-84, F-113), one per business and month on Bhava's default payment or
 * shipping path: sales, refunds, gateway fees and shipping at cost, payouts with their Route transfer references, and the
 * seller's balance with Bhava. Built from Phase 4's settlement_lines, reconciled against the gateway's settlement report for
 * the business's linked account, and written once (unique per business and month). There is no commission: the column is
 * held at 0 by the database. A business on its own gateway and courier has no statement.
 *
 * The month's figures, payouts and balance are worked out by usage/statement-month.js, the same computation as the usage
 * track's statement writer (usage/statements.js run), so the row says the same whichever writer made it (R10-STMT). The
 * gateway fees and shipping taken at payout are recorded as pass-through charges by their one writer, usage's
 * passThrough.collect (one row per payment or shipment, so running either job again never records them twice).
 *
 * The balance (opening, its movements, closing) is the seller's balance with Bhava from its ledger (payments/balance.js,
 * R9-M4-F1), never worked out here from the month's figures and carried to the next month: a refund shortfall is owed once,
 * on the balance, and the transfer that pays it off is the movement that clears it.
 */
const prevMonth = (month) => {
  const d = new Date(`${month}T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() - 1);
  return d.toISOString().slice(0, 10);
};

export function createStatements(ctx, { at }) {
  const { db } = ctx;
  const platformDb = db.platform ?? db;
  const passThrough = createPassThrough({ db });

  /** Which default paths the business is on. A business with no settings row is on Bhava's default. */
  async function paths() {
    const [pay] = await db.query('SELECT mode, linked_account_id FROM payment_settings WHERE tenant_id = $1', [tenantId()]);
    const [ship] = await db.query('SELECT mode, charge_billing FROM shipping_settings WHERE tenant_id = $1', [tenantId()]);
    // Courier charges billed monthly are on Bhava's invoice (9.10, money-3): statement-month.js keeps them out of the payout.
    return { payments: (pay?.mode ?? 'managed') === 'managed', shipping: (ship?.mode ?? 'managed') === 'managed', chargeBilling: ship?.charge_billing ?? 'payout', linkedAccount: pay?.linked_account_id ?? null };
  }

  /** What the gateway says it paid out to the linked account that month, or null when it can't be asked. */
  async function settledByGateway(linkedAccount, month) {
    const route = ctx.providers?.razorpay?.route;
    if (!linkedAccount || typeof route?.settlementReport !== 'function') return null;
    try {
      const [year, m] = month.split('-').map(Number);
      const items = await route.settlementReport({ linkedAccountId: linkedAccount }, { year, month: m });
      return items.reduce((sum, i) => sum + (i.kind === 'transfer' ? Number(i.amountPaise) : i.kind === 'reversal' ? -Number(i.amountPaise) : 0), 0);
    } catch (err) {
      reportError(err, { msg: 'billing.settlement_report_failed' });
      return null;
    }
  }

  /** Builds the current business's statement for `month` ('YYYY-MM-01'). Null when it is on no default path. Once only. */
  async function build(month) {
    const p = await paths();
    if (!p.payments && !p.shipping) return null;
    const [existing] = await db.query('SELECT * FROM settlement_statements WHERE tenant_id = $1 AND month = $2::date', [tenantId(), month]);
    if (existing) return existing;
    const { columns, figures } = await monthStatement(db, month, { chargeBilling: p.chargeBilling });
    // What the month paid out in all, as the gateway's report counts it: the payouts less the reversals of earlier months'
    // payouts (their own line, R10-STMT2), so such a reversal is no mismatch.
    const paidOut = figures.netPaidOutPaise;
    const gateway = p.payments ? await settledByGateway(p.linkedAccount, month) : null;
    const reconciliation = gateway === null ? 'pending' : gateway === paidOut ? 'matched' : 'mismatch';
    const [row] = await db.query(`${STATEMENT_INSERT} ON CONFLICT (tenant_id, month) DO NOTHING RETURNING *`,
      statementParams(month, columns, reconciliation, { gatewayPaise: gateway, payoutsPaise: columns.payoutsPaise, earlierPayoutReversalsPaise: figures.earlierReversalsPaise, paidOutPaise: paidOut }));
    await passThrough.collect(month);
    return row ?? (await db.query('SELECT * FROM settlement_statements WHERE tenant_id = $1 AND month = $2::date', [tenantId(), month]))[0];
  }

  const toStatement = (s) => ({
    id: Number(s.id), month: new Date(s.month).toISOString().slice(0, 10), openingBalance: balanceOf(s.opening_balance_paise), salesPaise: Number(s.sales_paise), refundsPaise: Number(s.refunds_paise),
    gatewayFeesPaise: Number(s.gateway_fees_paise), shippingPaise: Number(s.shipping_paise), commissionPaise: 0, payoutsPaise: Number(s.payouts_paise), closingBalance: balanceOf(s.closing_balance_paise),
    balanceMovements: (s.balance_movements ?? []).map(toStatementMovement),
    counts: { orders: Number(s.counts?.orders ?? 0), refunds: Number(s.counts?.refunds ?? 0), shipments: Number(s.counts?.shipments ?? 0) },
    payouts: splitPayouts(s.payouts).payouts, earlierPayoutReversals: splitPayouts(s.payouts).earlierReversals, reconciliation: s.reconciliation,
    hasPdf: Boolean(s.pdf_key), hasCsv: Boolean(s.csv_key), sentAt: s.sent_at ? new Date(s.sent_at).toISOString() : null,
  });

  async function list({ cursor, limit = 25 } = {}) {
    let after = null;
    if (cursor) {
      after = Buffer.from(cursor, 'base64url').toString();
      if (!/^\d{1,18}$/.test(after)) throw new ApiError('validation_failed', 'That page link has expired. Go back to the first page.', { fields: { cursor: 'Invalid cursor' } });
    }
    const rows = await db.query('SELECT * FROM settlement_statements WHERE tenant_id = $1 AND ($2::bigint IS NULL OR id < $2::bigint) ORDER BY id DESC LIMIT $3', [tenantId(), after, limit + 1]);
    const shown = rows.slice(0, limit);
    return { items: shown.map(toStatement), nextCursor: rows.length > limit ? Buffer.from(String(shown.at(-1).id)).toString('base64url') : null };
  }

  /** The job: on or after billing_settings.statement_day, last month's statement for every business that has none yet. */
  async function monthly() {
    const [settings] = await platformDb.query('SELECT statement_day FROM billing_settings LIMIT 1');
    const today = at();
    const india = new Date(today.getTime() + 330 * 60_000);
    if (india.getUTCDate() < Number(settings?.statement_day ?? 5)) return { built: 0 };
    const month = prevMonth(usageMonthOf(today));
    const businesses = await platformDb.query(
      `SELECT t.id FROM tenants t WHERE t.status NOT IN ('closed', 'killed') AND NOT EXISTS (SELECT 1 FROM settlement_statements s WHERE s.tenant_id = t.id AND s.month = $1::date)
         AND EXISTS (SELECT 1 FROM settlement_lines l WHERE l.tenant_id = t.id) ORDER BY t.id`,
      [month],
    );
    let built = 0;
    for (const { id } of businesses) {
      await withTenant(Number(id), async () => {
        try {
          if (await build(month)) built += 1;
        } catch (err) {
          reportError(err, { msg: 'billing.statement_failed', tenantId: Number(id) });
        }
      });
    }
    return { built, month };
  }

  return { build, list, monthly, toStatement, paths };
}
