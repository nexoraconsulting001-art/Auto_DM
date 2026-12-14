import crypto from 'node:crypto';
import { ProviderError } from '../../adapters/http.js';
import { ApiError, planOff } from '../../contracts/api/index.js';
import { financialYearOf, planRank, proratedPaise, usageMonthOf } from '../../contracts/billing.js';
import { log, reportError } from '../../platform/log.js';
import { tenantId, withTenant } from '../../tenancy.js';
import { alertsRepo } from '../alerts/index.js';
import { writeAudit } from '../audit/index.js';
import { opsAlert } from '../payments/util.js';
import { notePaymentMethod, paymentMarkKey } from '../referrals/service.js';
import { previousMonth } from '../usage/meter.js';
import { createPassThrough, usageChargesSql } from '../usage/pass-through.js';
import { creditLines, discountFor, taxedLine, totalsOf } from './money.js';
import { createReferralDays, paidUntil } from './referral-days.js';

/**
 * Bhava's own billing (PRD 3, 5.12), for one process's ctx. Prices, add-ons, the offer and every open rule are rows
 * (migration 700); nothing here names a price. No method takes an amount, a price or a discount from a caller.
 *
 *   catalog() / plan()                         what the owner may buy (the offered plans and add-ons, migration 1053, and
 *                                              always the business's own plan), and what the business is on
 *   change({ plan, cycle }, user)              an upgrade once its difference is paid (M3); a downgrade or a cycle change at the period's end.
 *                                              Only to an offered plan, or the one the business is on (notOffered)
 *   addItem({ code, quantity, requestKey }, user) / removeItem(id, user)   only an offered add-on is bought; what is held stays
 *   invoices.list(query) / invoices.get(id)    Bhava's invoices and credit notes to this business
 *   applyCharge / applyFailure / ...           what the provider's webhooks do (webhooks.js routes them here)
 *   renewals()                                 queues the next period's add-on lines; makes the monthly pass-through bills;
 *                                              ends what is unpaid of a plan or add-on no longer offered (retireNotOffered)
 *   applyBill / openBill / expireBill          one-off bills (billing_charges): an add-on charged when bought and granted
 *                                              once paid (M-1), an upgrade's difference (M3), the monthly and the final pass-through bill (M-2)
 *   graceSweep()                               reminders during grace, then the owner-locked pause (or Free) after it; the
 *                                              same for an unpaid pass-through bill (R9-BILL 2, PROVISIONAL)
 *   platform.*                                 the Platform Console's view and overrides (platform.js)
 *
 * Every change of state runs in one transaction under a per-business advisory lock, so two requests or a request and a
 * webhook for one business are applied one after the other. Inside such a transaction nothing but that transaction is used:
 * the database handle, the platform handle and the repos wait for it (one connection in tests). The provider is called inside
 * it where its answer decides what is written: a new subscription, and a queued add-on line (queueItem), whose "find by key,
 * else add" at the provider is not one step and so must never run twice at once for one line.
 */
const LOCK_SPACE = 70_701;
const DAY = 86_400_000;
/** A recurring line is queued with the provider this long before the period it pays for starts. */
export const QUEUE_AHEAD_MS = DAY;
const LIVE = ['active', 'past_due', 'grace'];
/** An add-on bought now is paid for on the provider's page within this long, or the purchase ends unpaid (M-1). */
export const PAY_WINDOW_MS = 60 * 60_000;
/** A recurring add-on is not bought this close to its plan's renewal (after the pay window), so the renewal can carry it. */
const RENEWAL_MARGIN_MS = 30 * 60_000;
/** The least the provider takes on one bill: a smaller pass-through total waits for the next bill. */
export const MIN_BILL_PAISE = 100;
/**
 * The pass-through kinds billed on Bhava's invoice (collected_by 'invoice'): the provider charge's name and the invoice line's
 * label. Shipping is here only for a seller billed monthly for its courier charges (shipping_settings.charge_billing).
 */
const INVOICED_PASS_THROUGH = Object.freeze({
  whatsapp: { name: 'WhatsApp messages, at cost', label: 'WhatsApp messages' },
  ai: { name: 'AI usage, at cost', label: 'AI usage' },
  shipping: { name: 'Shipping, at cost', label: 'Shipping' },
});

const iso = (value) => (value ? new Date(value).toISOString() : null);
const day = (value) => (value ? new Date(value).toISOString().slice(0, 10) : null);
const n = (value) => (value === null || value === undefined ? null : Number(value));
const monthsOf = (cycle) => (cycle === 'yearly' ? 12 : 1);

/** Turns a provider failure into the API's answer; anything else as it was. */
export function providerFailure(err) {
  if (!(err instanceof ProviderError)) return err;
  log.warn('billing.provider_failed', { kind: err.kind, status: err.status, code: err.code, delivery: err.delivery });
  return new ApiError('conflict', 'The payment provider didn’t answer. Please try again in a minute.', { reason: 'provider' });
}

export function createBilling(ctx, { now = () => new Date() } = {}) {
  const { db } = ctx;
  const platformDb = db.platform ?? db;
  const provider = () => ctx.providers.razorpay.billing;
  /** The key a payment's method mark is made with, read before the billing transaction (it is the platform's); null with no method. */
  const markKeyFor = async (payment) => (String(payment?.methodMark ?? '').trim() ? paymentMarkKey(platformDb, ctx.platform?.secrets) : null);
  const at = () => new Date(now());

  const lock = (t) => t.query('SELECT pg_advisory_xact_lock($1, $2)', [LOCK_SPACE, tenantId()]);
  /** One transaction for the current business, under its billing lock. */
  const locked = (fn) => db.tx(async (t) => {
    await lock(t);
    return fn(t);
  });
  // R7-MONEY-3b (provisional): referral credits paid out as free days past the paid period (referral-days.js).
  const referralDays = createReferralDays({ db, platformDb, locked, at });

  // ---- reading ----

  const settingsOf = async (q) => (await q.query('SELECT * FROM billing_settings LIMIT 1'))[0];
  const complete = (s) => Boolean(s?.legal_name && s.state_code && s.sac);
  const tenantOf = async (q) => (await q.query('SELECT id, name, legal_name, plan, billing_cycle FROM tenants WHERE id = $1', [tenantId()]))[0];
  const subOf = async (q, { forUpdate = false } = {}) => (await q.query(`SELECT * FROM subscriptions WHERE tenant_id = $1${forUpdate ? ' FOR UPDATE' : ''}`, [tenantId()]))[0] ?? null;
  const planOf = async (q, code) => (await q.query('SELECT code, name, rank, offered FROM plans WHERE code = $1', [code]))[0] ?? null;
  /**
   * A plan or add-on the owner's screens no longer offer (plans.offered, addons.offered, migration 1053) is never bought
   * by a direct call either. The business's own plan stays its own: a cycle change or a move back to it is allowed.
   */
  const notOffered = (what) => new ApiError('conflict', `This ${what} isn’t available.`, { reason: 'not_offered' });
  const priceOf = async (q, plan, cycle) => (await q.query('SELECT amount_paise FROM plan_prices WHERE plan_code = $1 AND cycle = $2', [plan, cycle]))[0];
  const offerRow = async (q, code) => (code ? (await q.query('SELECT * FROM offers WHERE code = $1', [code]))[0] ?? null : null);
  const asOffer = (row) => (row ? { code: row.code, name: row.name, percentOff: Number(row.percent_off), forLife: Boolean(row.for_life), appliesTo: row.applies_to } : null);

  /** Who the business is on an invoice, and where it is supplied: its invoice settings, else its name and Bhava's state. */
  async function buyerOf(q, settings) {
    const t = await tenantOf(q);
    const [own] = await q.query('SELECT legal_name, gstin, state_code, address FROM invoice_settings WHERE tenant_id = $1', [tenantId()]);
    const stateCode = own?.state_code || settings.state_code || '';
    return { legalName: own?.legal_name || t.legal_name || t.name, gstin: own?.gstin ?? '', stateCode, address: own?.address ?? '' };
  }
  const sellerOf = (s) => ({ legalName: s.legal_name, gstin: s.gstin, stateCode: s.state_code, address: s.address });

  /** The plan's line for one cycle, after the offer. */
  async function planLine(q, { plan, cycle, offer, settings, placeOfSupply, periodStart = null, periodEnd = null }) {
    const price = await priceOf(q, plan, cycle);
    const info = await planOf(q, plan);
    if (!price || !info) throw new ApiError('validation_failed', 'Choose a plan.', { fields: { plan: 'Choose a plan' } });
    const gross = Number(price.amount_paise);
    return taxedLine({
      kind: 'plan', code: plan, description: `${info.name} plan, ${cycle === 'yearly' ? 'yearly (12 months for the price of 10)' : 'monthly'}`, sac: settings.sac,
      quantity: 1, unitPaise: gross, grossPaise: gross, discountPaise: discountFor(gross, offer), rateBp: settings.tax_rate_bp,
      sellerState: settings.state_code, placeOfSupply, periodStart, periodEnd,
    });
  }

  /** An add-on's line: its own price at purchase, times quantity, times the months of the cycle it renews with. */
  function itemLine(item, addon, { offer, settings, placeOfSupply, months = 1 }) {
    const quantity = Number(item.quantity) * (item.cycle === 'monthly' ? months : 1);
    const unit = Number(item.unit_price_paise);
    const gross = unit * quantity;
    const discount = offer?.appliesTo === 'plan_and_addons' ? discountFor(gross, offer) : 0;
    return taxedLine({
      kind: item.kind, code: item.addon_code, description: `${addon?.name ?? item.addon_code}${item.cycle === 'monthly' && months > 1 ? `, ${months} months` : ''}`, sac: settings.sac,
      quantity, unitPaise: unit, grossPaise: gross, discountPaise: discount, rateBp: settings.tax_rate_bp, sellerState: settings.state_code, placeOfSupply,
    });
  }

  // ---- the provider's plans ----

  /** The provider's plan id for one charge amount, made once and kept in provider_plans (a platform table). */
  async function providerPlan({ plan, cycle, amountPaise, name }) {
    const [found] = await platformDb.query(`SELECT provider_plan_id FROM provider_plans WHERE provider = 'razorpay' AND plan_code = $1 AND cycle = $2 AND amount_paise = $3`, [plan, cycle, amountPaise]);
    if (found) return found.provider_plan_id;
    const made = await provider().ensurePlan({ code: plan, cycle, amountPaise, name });
    await platformDb.query(
      `INSERT INTO provider_plans (provider, plan_code, cycle, amount_paise, provider_plan_id) VALUES ('razorpay', $1, $2, $3, $4) ON CONFLICT DO NOTHING`,
      [plan, cycle, amountPaise, made.id],
    );
    const [kept] = await platformDb.query(`SELECT provider_plan_id FROM provider_plans WHERE provider = 'razorpay' AND plan_code = $1 AND cycle = $2 AND amount_paise = $3`, [plan, cycle, amountPaise]);
    return kept.provider_plan_id;
  }
  const planByProviderId = async (id) => (id ? (await platformDb.query(`SELECT plan_code, cycle, amount_paise FROM provider_plans WHERE provider = 'razorpay' AND provider_plan_id = $1`, [id]))[0] ?? null : null);

  // ---- telling the owner ----

  /**
   * Tells the owner through ctx.notify inside the transaction. Until billing's kinds are rows of NOTIFY_EVENTS (the contract
   * keeps 'billing.' reserved), notify refuses them before writing anything; the owner then gets an owner alert in the same
   * transaction instead, which the in-app list shows. Data is ids and numbers only; the words are Bhava's.
   */
  async function tell(t, { kind, key, data = {}, message }) {
    try {
      if (!ctx.notify?.emit) throw new Error('not a notification kind: no notify');
      await ctx.notify.emit({ event: kind, tenantId: tenantId(), audience: 'owner', key, data, link: '/billing' }, t);
      return 'notify';
    } catch (err) {
      if (!/kept for a later phase|not a notification kind/.test(String(err?.message))) throw err;
      await alertsRepo(t).raise({ kind, message, severity: 'critical', target: 'billing', dedupeKey: key });
      return 'alert';
    }
  }

  // ---- the plan follows what is paid ----

  /**
   * Moves tenants.plan to what the subscription says, through one plan_changes row (the trigger moves the plan). Runs after
   * the transaction that changed the subscription, on the platform handle, and re-reads both rows under their locks, so of
   * two changes made at once the plan always ends as the subscription's last word. A subscription that was never paid moves
   * nothing. A cancelled one runs to the end of the period already paid for (user decision 2026-11-26, F-51), then moves the
   * business to Free: until then it changes nothing, and fallBackEnded() (the renewals job) moves it once the period ends.
   */
  async function syncPlan(business, { actor = 'billing', source = 'billing', reason = '' } = {}) {
    return platformDb.tx(async (p) => {
      const [s] = await p.query('SELECT plan, cycle, status, current_period_end, free_days FROM subscriptions WHERE tenant_id = $1 FOR UPDATE', [business]);
      if (!s) return null;
      const [t] = await p.query('SELECT plan, billing_cycle FROM tenants WHERE id = $1 FOR UPDATE', [business]);
      // Paid until the period's end plus the referral free days not used yet (R7-MONEY-3b).
      const paidAhead = Boolean(s.current_period_end) && paidUntil(s) > at();
      const want = s.status === 'cancelled' ? (paidAhead ? null : { plan: 'free', cycle: t.billing_cycle }) : s.current_period_end ? { plan: s.plan, cycle: s.cycle } : null;
      if (!want || (t.plan === want.plan && t.billing_cycle === want.cycle)) return null;
      await p.query(
        `INSERT INTO plan_changes (tenant_id, from_plan, to_plan, from_cycle, to_cycle, actor, source, reason) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [business, t.plan, want.plan, t.billing_cycle, want.cycle, actor, source, reason.slice(0, 500)],
      );
      return want;
    });
  }

  /**
   * An open pass-through bill whose grace ran out holds the business suspended until it is paid, as an unpaid plan does
   * (R9-BILL decision 2, PROVISIONAL): the same owner-locked pause and tenants.status. Bhava's team resuming billing
   * releases it (hold_released_at). SQL on billing_charges as b.
   */
  const BILL_HOLDS = `b.kind = 'pass_through' AND b.status = 'open' AND b.suspended_at IS NOT NULL AND b.hold_released_at IS NULL`;

  /**
   * Moves tenants.status to what the subscription says (PRD 5.1, 5.12; R3-MONEY-1): a suspended subscription (or an unpaid
   * bill past its grace, BILL_HOLDS) suspends the business, and when neither holds it the business gets back the status it
   * had. Only a suspension billing made is lifted (billing_suspended_from marks it). Runs after the transaction that changed the subscription, on the platform
   * handle (the app login cannot write tenants.status), re-reading both rows under their locks, so it always ends at the
   * subscription's last word; graceSweep() runs it for any business whose two rows disagree.
   */
  async function syncStatus(business) {
    return platformDb.tx(async (p) => {
      const [s] = await p.query('SELECT status FROM subscriptions WHERE tenant_id = $1 FOR UPDATE', [business]);
      await p.query('SELECT id FROM tenants WHERE id = $1 FOR UPDATE', [business]);
      const [held] = await p.query(`SELECT 1 FROM billing_charges b WHERE b.tenant_id = $1 AND ${BILL_HOLDS} LIMIT 1`, [business]);
      if (s?.status === 'suspended' || held) {
        return (await p.query(
          `UPDATE tenants SET status = 'suspended', billing_suspended_from = status WHERE id = $1 AND status IN ('onboarding', 'active', 'paused') RETURNING id`,
          [business],
        )).length > 0;
      }
      return (await p.query(
        `UPDATE tenants SET status = billing_suspended_from, billing_suspended_from = NULL WHERE id = $1 AND status = 'suspended' AND billing_suspended_from IS NOT NULL RETURNING id`,
        [business],
      )).length > 0;
    });
  }

  // ---- the owner-locked pause ----

  /** The billing hold on sends: an owner-locked pause (4.12). A pause support set stays support's. */
  async function holdSends(t) {
    await t.query(
      `UPDATE compliance_settings SET paused = true, paused_by = CASE WHEN paused AND paused_by = 'ops' THEN 'ops' ELSE 'billing' END,
         paused_at = COALESCE(paused_at, now()), pause_reason = CASE WHEN paused AND paused_by = 'ops' THEN pause_reason ELSE 'Billing: payment overdue' END, updated_at = now()
       WHERE tenant_id = $1`,
      [tenantId()],
    );
  }
  /** Lifts billing's hold only: an owner's or support's own pause stays, and so does billing's while an unpaid bill holds it. */
  async function releaseSends(t) {
    const rows = await t.query(
      `UPDATE compliance_settings SET paused = false, paused_by = NULL, paused_at = NULL, pause_reason = '', pause_store = false, updated_at = now()
       WHERE tenant_id = $1 AND paused AND paused_by = 'billing' AND NOT EXISTS (SELECT 1 FROM billing_charges b WHERE b.tenant_id = $1 AND ${BILL_HOLDS}) RETURNING tenant_id`,
      [tenantId()],
    );
    return rows.length > 0;
  }
  /** A grace reminder (F-53), for an unpaid plan or bill: one a day, by its key. -> how the owner was told */
  const remindGrace = (t, { key, daysLeft, data, what }) => tell(t, {
    kind: 'billing.grace_reminder', key, data: { days: daysLeft, ...data },
    message: `${what} is overdue. Sending pauses in ${daysLeft} day${daysLeft === 1 ? '' : 's'} unless it is paid.`,
  });
  /** Grace ran out: the owner-locked pause of every send, the owner told, audited. The caller syncs tenants.status after it commits. */
  async function suspendSends(t, { key, data, target, message }) {
    await holdSends(t);
    await tell(t, { kind: 'billing.suspended', key, data, message });
    await writeAudit(t, { actor: 'billing', action: 'billing.suspended', target });
  }
  /** Bills due (R9-BILL 2): the open pass-through bills, oldest first, with their grace and whether one holds the business. */
  async function billsDue(q) {
    const rows = await q.query(
      `SELECT id, amount_paise, provider_url, created_at, grace_until, suspended_at, hold_released_at FROM billing_charges
       WHERE tenant_id = $1 AND kind = 'pass_through' AND status = 'open' ORDER BY id`,
      [tenantId()],
    );
    return rows.map((b) => ({
      id: Number(b.id), amountPaise: Number(b.amount_paise), createdAt: iso(b.created_at), graceUntil: iso(b.grace_until),
      suspended: Boolean(b.suspended_at && !b.hold_released_at), payUrl: b.provider_url || null,
    }));
  }

  /** The compliance row exists before a transaction touches it (repos.compliance.settings makes it, with its salt). */
  const ensureCompliance = async () => {
    await ctx.repos.compliance?.settings?.();
  };
  const switchesChanged = async () => {
    try {
      ctx.compliance?.invalidateSwitches?.();
      await ctx.compliance?.poke?.();
    } catch (err) {
      reportError(err, { msg: 'billing.switches_failed' });
    }
  };

  // ---- issuing documents ----

  /**
   * Writes one document and all its lines in the caller's transaction. The database numbers it (one series per type and
   * financial year, no gaps), refuses a second document for the same source_ref before taking a number, checks at commit
   * that the totals are the sum of the lines, and never lets it change again.
   */
  async function issue(t, { docType = 'invoice', sourceRef, lines, settings, buyer, placeOfSupply, periodStart = null, periodEnd = null, originalInvoiceId = null, reason = '', issuedAt = null }) {
    if (!lines.length) throw new Error('A document needs at least one line');
    const totals = totalsOf(lines);
    const [doc] = await t.query(
      `INSERT INTO bhava_invoices (tenant_id, doc_type, fy, seq, number, issued_at, source_ref, period_start, period_end, original_invoice_id, reason, seller, buyer, place_of_supply,
         taxable_paise, cgst_paise, sgst_paise, igst_paise, total_paise)
       VALUES ($1, $2, 0, 0, '', COALESCE($3::timestamptz, now()), $4, $5::date, $6::date, $7, $8, $9::jsonb, $10::jsonb, $11, $12, $13, $14, $15, $16) RETURNING *`,
      [tenantId(), docType, issuedAt ? iso(issuedAt) : null, sourceRef, periodStart, periodEnd, originalInvoiceId, reason.slice(0, 500), JSON.stringify(sellerOf(settings)), JSON.stringify(buyer), placeOfSupply,
        totals.taxablePaise, totals.cgstPaise, totals.sgstPaise, totals.igstPaise, totals.totalPaise],
    );
    let position = 0;
    for (const line of lines) {
      await t.query(
        `INSERT INTO bhava_invoice_lines (tenant_id, invoice_id, position, kind, code, description, sac, quantity, unit_paise, gross_paise, discount_paise, taxable_paise, rate_bp,
           cgst_paise, sgst_paise, igst_paise, period_start, period_end)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17::date, $18::date)`,
        [tenantId(), doc.id, line.position ?? ++position, line.kind, line.code, line.description, line.sac ?? '', line.quantity, line.unitPaise, line.grossPaise, line.discountPaise,
          line.taxablePaise, line.rateBp, line.cgstPaise, line.sgstPaise, line.igstPaise, line.periodStart ?? null, line.periodEnd ?? null],
      );
    }
    return doc;
  }

  // ---- views ----

  const addonsByCode = async (q) => new Map((await q.query('SELECT * FROM addons')).map((a) => [a.code, a]));
  const toItem = (row, addons) => ({
    id: Number(row.id), code: row.addon_code, name: addons.get(row.addon_code)?.name ?? row.addon_code, kind: row.kind, cycle: row.cycle, quantity: Number(row.quantity),
    unitPricePaise: Number(row.unit_price_paise), startsAt: iso(row.starts_at), endsAt: iso(row.ends_at),
  });
  /** Lines that run now: granted (paid for, M-1) and not ended. A purchase waiting for its payment is not one. */
  const runningItems = (q) => q.query('SELECT * FROM subscription_items WHERE tenant_id = $1 AND granted_at IS NOT NULL AND (ends_at IS NULL OR ends_at > now()) ORDER BY id', [tenantId()]);

  /** What the business is on, as billing.plan answers it. */
  async function plan(q = db) {
    const t = await tenantOf(q);
    const s = await subOf(q);
    const info = await planOf(q, t.plan);
    const addons = await addonsByCode(q);
    const items = await runningItems(q);
    const offer = asOffer(await offerRow(q, s?.offer_code));
    const [paid] = await q.query(`SELECT 1 FROM billing_payments WHERE tenant_id = $1 AND status = 'captured' LIMIT 1`, [tenantId()]);
    const pending = s && s.status !== 'cancelled' && !s.current_period_end && s.plan !== t.plan;
    let next = 0;
    if (s && s.status !== 'cancelled') {
      const nextPlan = s.next_plan ?? s.plan;
      const nextCycle = s.next_cycle ?? s.cycle;
      if (nextPlan !== 'free') {
        const price = await priceOf(q, nextPlan, nextCycle);
        const gross = Number(price?.amount_paise ?? 0);
        next += gross - discountFor(gross, offer);
        for (const item of items) {
          const due = item.cycle === 'monthly' ? !item.ends_at || (s.current_period_end && new Date(item.ends_at) > new Date(s.current_period_end)) : item.billed_through === null;
          if (!due) continue;
          const gross2 = Number(item.unit_price_paise) * Number(item.quantity) * (item.cycle === 'monthly' ? monthsOf(nextCycle) : 1);
          next += gross2 - (offer?.appliesTo === 'plan_and_addons' ? discountFor(gross2, offer) : 0);
        }
      }
    }
    return {
      plan: t.plan, planName: info?.name ?? t.plan, cycle: t.billing_cycle, status: s?.status ?? 'active', nextChargePaise: next,
      periodEnd: iso(s?.current_period_end), graceUntil: iso(s?.grace_until),
      nextPlan: s?.next_plan ?? (pending ? s.plan : null), nextCycle: s?.next_cycle ?? (pending && s.cycle !== t.billing_cycle ? s.cycle : null),
      offer: offer && { code: offer.code, name: offer.name, percentOff: offer.percentOff, forLife: offer.forLife },
      hasPaymentMethod: Boolean(paid), items: items.map((row) => toItem(row, addons)),
      freeDays: Number(s?.free_days ?? 0), referralDays: await referralDays.history(q), billsDue: await billsDue(q),
    };
  }

  /** Why this business may not buy an add-on now, or null. */
  async function unavailable(q, addon, { tenant, settings, items }) {
    const rank = planRank(tenant.plan);
    if (addon.included_from && rank >= planRank(addon.included_from)) return 'included';
    if (rank < planRank(addon.min_plan)) return 'needs_plan';
    if (addon.kind === 'pack' && tenant.plan === 'free' && !settings.free_can_buy_packs) return 'needs_plan';
    if (!addon.many && items.some((i) => i.addon_code === addon.code)) return 'already_has';
    return null;
  }

  /** The offer a first payment would take now: the one this business already holds, else the launch offer while places last. */
  async function offerOpen(q) {
    const [held] = await q.query('SELECT o.* FROM offer_claims c JOIN offers o ON o.code = c.offer_code WHERE c.tenant_id = $1 ORDER BY c.claimed_at LIMIT 1', [tenantId()]);
    if (held) return held;
    const [launch] = await q.query(`SELECT * FROM offers WHERE code = 'launch' AND active AND claimed < max_accounts`);
    return launch ?? null;
  }

  async function catalog(q = db) {
    const tenant = await tenantOf(q);
    const settings = await settingsOf(q);
    const plans = await q.query(
      `SELECT p.code, p.name, p.rank, m.amount_paise AS monthly, y.amount_paise AS yearly, f.limit_value AS dms, (f.plan_code IS NOT NULL) AS has_dms
       FROM plans p JOIN plan_prices m ON m.plan_code = p.code AND m.cycle = 'monthly' JOIN plan_prices y ON y.plan_code = p.code AND y.cycle = 'yearly'
       LEFT JOIN plan_features f ON f.plan_code = p.code AND f.feature = 'dms.monthly'
       WHERE p.offered OR p.code = $1 ORDER BY p.rank`,
      [tenant.plan],
    );
    const items = await runningItems(q);
    const addons = await q.query('SELECT * FROM addons WHERE active AND offered ORDER BY position, code');
    const out = [];
    for (const a of addons) {
      const why = await unavailable(q, a, { tenant, settings, items });
      out.push({
        code: a.code, name: a.name, kind: a.kind, pricePaise: Number(a.price_paise), cycle: a.cycle, feature: a.feature, minPlan: a.min_plan, includedFrom: a.included_from,
        meter: a.meter, units: n(a.units), many: Boolean(a.many), available: !why, unavailable: why,
      });
    }
    const offer = asOffer(await offerOpen(q));
    return {
      plans: plans.map((p) => ({ code: p.code, name: p.name, rank: Number(p.rank), monthlyPaise: Number(p.monthly), yearlyPaise: Number(p.yearly), includedDms: p.has_dms ? n(p.dms) : 0, current: p.code === tenant.plan })),
      addons: out, taxRateBp: Number(settings.tax_rate_bp), offer: offer && { code: offer.code, name: offer.name, percentOff: offer.percentOff, forLife: offer.forLife },
    };
  }

  // ---- changing the plan ----

  const needSettings = (settings) => {
    if (!complete(settings)) throw new ApiError('conflict', 'Paid plans aren’t open yet. Please try again later.', { reason: 'billing_not_ready' });
  };

  /**
   * What an upgrade now charges (M3): the dearer plan's price less the current plan's, both at the subscription's cycle and
   * after its offer, for what is left of the paid period. With billing_settings.proration 'daily' the days left; otherwise
   * each month begun is a month charged (all of it for a monthly plan), as for an add-on bought mid-period (firstLine).
   */
  async function upgradeLine(q, { s, target, offer, settings, placeOfSupply }) {
    const [from, to] = [await priceOf(q, s.plan, s.cycle), await priceOf(q, target, s.cycle)];
    const info = await planOf(q, target);
    if (!from || !to || !info) throw new ApiError('validation_failed', 'Choose a plan.', { fields: { plan: 'Choose a plan' } });
    const full = Math.max(0, Number(to.amount_paise) - Number(from.amount_paise));
    const months = monthsOf(s.cycle);
    const end = +new Date(s.current_period_end);
    const start = s.current_period_start ? +new Date(s.current_period_start) : end - months * 30 * DAY;
    const left = Math.max(0, end - +at());
    let gross;
    let part;
    if (settings.proration === 'daily') {
      const daysInCycle = Math.max(1, Math.round((end - start) / DAY));
      const daysLeft = Math.min(daysInCycle, Math.max(1, Math.ceil(left / DAY)));
      gross = proratedPaise(full, { rule: 'daily', daysLeft, daysInCycle });
      part = `${daysLeft} of ${daysInCycle} days`;
    } else {
      const monthsLeft = Math.min(months, Math.max(1, Math.ceil(left / ((end - start) / months))));
      gross = proratedPaise(full, { rule: 'daily', daysLeft: monthsLeft, daysInCycle: months });
      part = months > 1 ? `${monthsLeft} of ${months} months` : 'rest of this month';
    }
    return taxedLine({
      kind: 'plan', code: target, description: `Upgrade to ${info.name} plan, ${part}`, sac: settings.sac, quantity: 1, unitPaise: gross, grossPaise: gross,
      discountPaise: discountFor(gross, offer), rateBp: settings.tax_rate_bp, sellerState: settings.state_code, placeOfSupply,
      periodStart: day(at()), periodEnd: day(s.current_period_end),
    });
  }

  /**
   * Moves a paid subscription up to `plan` for the rest of its period, once the difference is paid (or was nothing). Razorpay
   * charges the dearer plan from the next cycle (at cycle_end: a change 'now' may charge again what was just paid); a new
   * cycle, when asked for, starts then too.
   */
  async function moveUp(t, s, { plan: target, cycle, planId }) {
    await provider().changeSubscription(s.provider_subscription_id, { planId, at: 'cycle_end' });
    const later = cycle !== s.cycle;
    await t.query('UPDATE subscriptions SET plan = $2, next_plan = $3, next_cycle = $4, updated_at = now() WHERE id = $1', [s.id, target, later ? target : null, later ? cycle : null]);
  }

  /**
   * Grants a paid upgrade bill (applyBill): only while the subscription is still in the paid period the bill was priced for
   * and still below the plan bought. -> true when moved
   */
  async function grantUpgrade(t, bill) {
    const s = await subOf(t, { forUpdate: true });
    if (!s?.provider_subscription_id || !LIVE.includes(s.status) || !s.current_period_end || s.next_plan === 'free') return false;
    if (+new Date(s.current_period_end) !== +new Date(bill.period_end) || planRank(bill.plan_code) <= planRank(s.plan)) return false;
    // A renewal charged since the bill was made has moved the period on, even when its end reads the same (Razorpay's periods
    // are whole seconds: two charges in one second end in the same second). The difference was priced for a period now over.
    const [renewed] = await t.query(
      `SELECT 1 FROM billing_payments WHERE tenant_id = $1 AND provider_subscription_id = $2 AND status = 'captured' AND created_at >= $3::timestamptz LIMIT 1`,
      [tenantId(), s.provider_subscription_id, iso(bill.created_at)],
    );
    if (renewed) return false;
    await moveUp(t, s, { plan: bill.plan_code, cycle: bill.plan_cycle, planId: bill.provider_plan_id });
    await writeAudit(t, { actor: 'billing', action: 'billing.change', target: 'plan', details: { from: s.plan, to: bill.plan_code, cycle: bill.plan_cycle, effective: 'paid', bill: Number(bill.id) } });
    return true;
  }

  async function change({ plan: target, cycle: wanted }, user) {
    const targetPlan = await planOf(db, target);
    if (!targetPlan) throw new ApiError('validation_failed', 'Choose a plan.', { fields: { plan: 'Choose a plan' } });
    const settings = await settingsOf(db);
    const before = await subOf(db);
    const tenant = await tenantOf(db);
    if (!targetPlan.offered && target !== tenant.plan) throw notOffered('plan');
    const cycle = target === 'free' ? tenant.billing_cycle : wanted ?? before?.next_cycle ?? before?.cycle ?? tenant.billing_cycle ?? 'monthly';
    const actor = user.actor ?? `user:${user.id}`;

    // The provider's plans for both prices this change could need, made before the lock: with the offer and without.
    const ids = {};
    let placeOfSupply = '';
    if (target !== 'free') {
      needSettings(settings);
      const buyer = await buyerOf(db, settings);
      placeOfSupply = buyer.stateCode;
      const offers = [null, asOffer(before?.offer_code ? await offerRow(db, before.offer_code) : await offerOpen(db))].filter((o, i) => i === 0 || o);
      for (const offer of offers) {
        const line = await planLine(db, { plan: target, cycle, offer, settings, placeOfSupply });
        ids[offer?.code ?? ''] = await providerPlan({ plan: target, cycle, amountPaise: line.totalPaise, name: line.description }).catch((err) => { throw providerFailure(err); });
      }
    }

    let result;
    try {
      result = await locked(async (t) => {
        const tNow = await tenantOf(t);
        // Asked again under the lock: the plan the business is on may have changed since, and so may what is offered.
        if (!(await planOf(t, target)).offered && target !== tNow.plan) throw notOffered('plan');
        const s = await subOf(t, { forUpdate: true });
        const audit = (effective) => writeAudit(t, { actor, action: 'billing.change', target: 'plan', details: { from: tNow.plan, to: target, cycle, effective } });
        const live = s && s.provider_subscription_id && s.status !== 'cancelled';

        // An upgrade waiting for its payment (M3): the same upgrade asked again answers its bill; any other change ends that
        // bill first, so it can no longer be paid and the plan it would buy is never granted. A bill the provider has already
        // been paid (or could not be asked about) stays, and its payment is applied when it comes: the change waits for that.
        const [waiting] = await t.query(`SELECT * FROM billing_charges WHERE tenant_id = $1 AND kind = 'plan' AND status = 'open' FOR UPDATE`, [tenantId()]);
        if (waiting) {
          const same = live && waiting.plan_code === target && waiting.plan_cycle === cycle && s.current_period_end && +new Date(waiting.period_end) === +new Date(s.current_period_end)
            && (!waiting.expires_at || new Date(waiting.expires_at) > at());
          if (same) return { effective: 'now', checkoutUrl: null, billId: Number(waiting.id) };
          if (!(await closeBill(t, waiting))) {
            throw new ApiError('conflict', 'Your upgrade payment is still being processed. Please try again in a few minutes.', { reason: 'upgrade_pending' });
          }
          await writeAudit(t, { actor, action: 'billing.upgrade_cancelled', target: `bill:${waiting.id}`, details: { plan: waiting.plan_code, cycle: waiting.plan_cycle } });
        }

        if (target === 'free') {
          if (!live) {
            await audit('now');
            return { effective: 'now', checkoutUrl: null, toFree: tNow.plan !== 'free' };
          }
          if (s.status === 'suspended') throw new ApiError('conflict', 'Pay what is due first, then change your plan.', { reason: 'suspended' });
          if (!s.current_period_end) {
            await provider().cancel(s.provider_subscription_id, { atCycleEnd: false });
            // Never paid: the offer place it held goes back (M-8).
            if (s.offer_code) await t.query('SELECT release_offer_hold($1, false)', [s.offer_code]);
            await t.query(`UPDATE subscriptions SET status = 'cancelled', cancelled_at = now(), next_plan = NULL, next_cycle = NULL, offer_code = NULL, updated_at = now() WHERE id = $1`, [s.id]);
            await audit('now');
            return { effective: 'now', checkoutUrl: null };
          }
          if (s.next_plan !== 'free') {
            await provider().cancel(s.provider_subscription_id, { atCycleEnd: true });
            await t.query(`UPDATE subscriptions SET next_plan = 'free', next_cycle = NULL, updated_at = now() WHERE id = $1`, [s.id]);
          }
          await audit('period_end');
          return { effective: 'period_end', checkoutUrl: null };
        }

        const offerCode = live ? s.offer_code : null;
        if (!live) {
          // A first paying subscription (or one after a cancelled one): a place in the offer is held here, under the offer
          // row's lock, and comes back if anything below fails, because the hold is part of this transaction. The first
          // captured payment makes it final (applyCharge); unpaid, it is given back (releaseOfferHolds, M-8).
          const open = await offerOpen(t);
          let claimed = null;
          if (open && ids[open.code]) {
            const [{ ok }] = await t.query('SELECT claim_offer($1) AS ok', [open.code]);
            if (ok) claimed = open.code;
          }
          // The old subscription Bhava ended must be ended at the provider first, or both would charge (M-6).
          if (s?.provider_cancel_pending && !(await settleProviderCancel(t))) {
            throw new ApiError('conflict', 'Your previous Bhava subscription is still being closed. Please try again in a few minutes.', { reason: 'provider' });
          }
          const planId = ids[claimed ?? ''];
          const [owner] = await t.query(`SELECT name, phone, email FROM users WHERE tenant_id = $1 AND role = 'owner' ORDER BY id LIMIT 1`, [tenantId()]);
          const customerId = s?.provider_customer_id ?? (await provider().createCustomer({ name: tNow.legal_name || tNow.name, email: owner?.email ?? '', phone: owner?.phone ?? '', reference: `tenant:${tenantId()}` })).id;
          const made = await provider().createSubscription({ customerId, planId, notes: { tenant: String(tenantId()) } });
          if (s) {
            await t.query(
              `UPDATE subscriptions SET plan = $2, cycle = $3, status = 'active', provider_customer_id = $4, provider_subscription_id = $5, current_period_start = NULL, current_period_end = NULL,
                 grace_until = NULL, offer_code = $6, next_plan = NULL, next_cycle = NULL, suspended_at = NULL, cancelled_at = NULL, updated_at = now() WHERE id = $1`,
              [s.id, target, cycle, customerId, made.id, claimed],
            );
          } else {
            await t.query(
              `INSERT INTO subscriptions (tenant_id, plan, cycle, status, provider_customer_id, provider_subscription_id, offer_code) VALUES ($1, $2, $3, 'active', $4, $5, $6)`,
              [tenantId(), target, cycle, customerId, made.id, claimed],
            );
          }
          await audit('now');
          return { effective: 'now', checkoutUrl: made.hostedUrl ?? null };
        }

        const planId = ids[offerCode ?? ''];
        if (!planId) throw new ApiError('conflict', 'Prices just changed. Please try again.', { reason: 'retry' });
        if (s.status === 'suspended') throw new ApiError('conflict', 'Pay what is due first, then change your plan.', { reason: 'suspended' });
        if (!s.current_period_end) {
          // Not paid yet: the subscription waiting for its first payment is changed in place, and its offer hold renewed.
          if (s.offer_code) await t.query('SELECT claim_offer($1)', [s.offer_code]);
          const changed = await provider().changeSubscription(s.provider_subscription_id, { planId, at: 'now' });
          await t.query('UPDATE subscriptions SET plan = $2, cycle = $3, next_plan = NULL, next_cycle = NULL, updated_at = now() WHERE id = $1', [s.id, target, cycle]);
          await audit('now');
          return { effective: 'now', checkoutUrl: changed.hostedUrl ?? null };
        }
        if (s.plan === target && s.cycle === cycle) {
          if (s.next_plan === 'free') throw new ApiError('conflict', 'Your plan ends when this period does. Pick a plan again after that.', { reason: 'ending' });
          if (s.next_plan) {
            await provider().changeSubscription(s.provider_subscription_id, { planId, at: 'cycle_end' });
            await t.query('UPDATE subscriptions SET next_plan = NULL, next_cycle = NULL, updated_at = now() WHERE id = $1', [s.id]);
            await audit('now');
          }
          return { effective: 'now', checkoutUrl: null };
        }
        if (s.next_plan === 'free') throw new ApiError('conflict', 'Your plan ends when this period does. Pick a plan again after that.', { reason: 'ending' });
        if (s.next_plan === target && (s.next_cycle ?? s.cycle) === cycle) return { effective: 'period_end', checkoutUrl: null };
        if (planRank(target) > planRank(s.plan)) {
          // Charged first, on its own bill, and granted only once that is paid (M3; the M-1 principle, user decision
          // 2026-11-30): the difference for what is left of this paid period. Razorpay is never asked to change the plan now,
          // which may or may not charge; once paid it charges the dearer plan from the next cycle (moveUp).
          if (+new Date(s.current_period_end) - +at() < PAY_WINDOW_MS + RENEWAL_MARGIN_MS) {
            throw new ApiError('conflict', 'Your plan renews within the next two hours. Upgrade after it renews.', { reason: 'renewing' });
          }
          const pos = placeOfSupply || settings.state_code;
          const line = await upgradeLine(t, { s, target, offer: asOffer(await offerRow(t, s.offer_code)), settings, placeOfSupply: pos });
          if (line.totalPaise <= 0) {
            // Nothing to pay (the same price, or an offer took it all): moved now.
            await moveUp(t, s, { plan: target, cycle, planId });
            await audit('now');
            return { effective: 'now', checkoutUrl: null };
          }
          const [{ count }] = await t.query(`SELECT count(*)::int AS count FROM billing_charges WHERE tenant_id = $1 AND kind = 'plan'`, [tenantId()]);
          const [bill] = await t.query(
            `INSERT INTO billing_charges (tenant_id, kind, charge_key, amount_paise, lines, place_of_supply, period_end, expires_at, plan_code, plan_cycle, provider_plan_id)
             VALUES ($1, 'plan', $2, $3, $4::jsonb, $5, $6::timestamptz, $7::timestamptz, $8, $9, $10) RETURNING id`,
            [tenantId(), `plan:${s.id}:${count + 1}`, line.totalPaise, JSON.stringify([line]), pos, iso(s.current_period_end), iso(+at() + PAY_WINDOW_MS), target, cycle, planId],
          );
          await audit('on_payment');
          return { effective: 'now', checkoutUrl: null, billId: Number(bill.id) };
        }
        await provider().changeSubscription(s.provider_subscription_id, { planId, at: 'cycle_end' });
        await t.query('UPDATE subscriptions SET next_plan = $2, next_cycle = $3, updated_at = now() WHERE id = $1', [s.id, target, cycle]);
        await audit('period_end');
        return { effective: 'period_end', checkoutUrl: null };
      });
    } catch (err) {
      throw providerFailure(err);
    }

    if (result.billId) {
      // The provider's page to pay the upgrade on. With its answer lost the upgrade waits unpaid; asked again, the same receipt.
      try {
        result.checkoutUrl = await openBill(result.billId);
      } catch (err) {
        throw providerFailure(err);
      }
    }
    if (target === 'free' && result.effective === 'period_end') await endUnpaid(actor);
    if (target === 'free' && result.effective === 'now') {
      await endWithSubscription(actor);
      await finalBill();
    }
    if (result.toFree) {
      // No subscription to end (a plan set by the console): the owner's own move to Free is recorded as theirs.
      await platformDb.query(
        `INSERT INTO plan_changes (tenant_id, from_plan, to_plan, from_cycle, to_cycle, actor, source, reason) SELECT id, plan, 'free', billing_cycle, billing_cycle, $2, 'owner', '' FROM tenants WHERE id = $1 AND plan <> 'free'`,
        [tenantId(), actor],
      );
    } else {
      await syncPlan(tenantId(), { actor, source: 'owner' });
    }
    return { plan: await plan(), effective: result.effective, checkoutUrl: result.checkoutUrl };
  }

  // ---- add-ons, packs, services, setup ----

  /** The feature an add-on switches on, as this business's override; an extra seat raises a counted limit. */
  async function switchOn(t, addon, tenant) {
    if (!addon.feature) return;
    if (addon.feature === 'staff.seats') {
      const [base] = await t.query(`SELECT limit_value FROM plan_features WHERE plan_code = $1 AND feature = 'staff.seats'`, [tenant.plan]);
      if (!base || base.limit_value === null) return; // no limit on this plan: a seat changes nothing yet
      const [{ seats }] = await t.query(`SELECT COALESCE(sum(quantity), 0)::int AS seats FROM subscription_items WHERE tenant_id = $1 AND addon_code = $2 AND granted_at IS NOT NULL AND (ends_at IS NULL OR ends_at > now())`, [tenantId(), addon.code]);
      await t.query(
        `INSERT INTO tenant_features (tenant_id, feature, enabled, limit_value) VALUES ($1, 'staff.seats', true, $2) ON CONFLICT (tenant_id, feature) DO UPDATE SET enabled = true, limit_value = EXCLUDED.limit_value`,
        [tenantId(), Number(base.limit_value) + Number(seats)],
      );
      return;
    }
    await t.query(`INSERT INTO tenant_features (tenant_id, feature, enabled, limit_value) VALUES ($1, $2, true, NULL) ON CONFLICT (tenant_id, feature) DO UPDATE SET enabled = true`, [tenantId(), addon.feature]);
  }

  /** Takes an add-on's feature away once nothing that brings it runs any more. */
  async function switchOffEnded(t) {
    const ended = await t.query(
      `SELECT DISTINCT a.feature FROM subscription_items i JOIN addons a ON a.code = i.addon_code
       WHERE i.tenant_id = $1 AND a.feature IS NOT NULL AND a.feature <> 'staff.seats' AND i.granted_at IS NOT NULL AND i.ends_at IS NOT NULL AND i.ends_at <= now()
         AND NOT EXISTS (SELECT 1 FROM subscription_items j JOIN addons b ON b.code = j.addon_code WHERE j.tenant_id = i.tenant_id AND b.feature = a.feature AND j.granted_at IS NOT NULL AND (j.ends_at IS NULL OR j.ends_at > now()))`,
      [tenantId()],
    );
    for (const { feature } of ended) await t.query('DELETE FROM tenant_features WHERE tenant_id = $1 AND feature = $2 AND enabled', [tenantId(), feature]);
    return ended.length;
  }

  // ---- one-off bills: an add-on bought now, the monthly pass-through bill (M-1, M-2; billing_charges) ----

  const receiptOf = (bill) => `bhava-bill-${bill.id}`;
  const billingNotReady = () => {
    const err = new Error('Bhava’s legal name, state and SAC are not set: no invoice can be issued');
    err.code = 'billing_not_ready';
    return err;
  };

  /** The provider's customer for this business: its subscription's, else one made now (and kept on the subscription). */
  async function customerOf(t) {
    const s = await subOf(t);
    if (s?.provider_customer_id) return s.provider_customer_id;
    const tNow = await tenantOf(t);
    const [owner] = await t.query(`SELECT name, phone, email FROM users WHERE tenant_id = $1 AND role = 'owner' ORDER BY id LIMIT 1`, [tenantId()]);
    const made = await provider().createCustomer({ name: tNow.legal_name || tNow.name, email: owner?.email ?? '', phone: owner?.phone ?? '', reference: `tenant:${tenantId()}` });
    if (s) await t.query('UPDATE subscriptions SET provider_customer_id = $2, updated_at = now() WHERE id = $1 AND provider_customer_id IS NULL', [s.id, made.id]);
    return made.id;
  }

  /**
   * Makes the bill at the provider, under the billing lock, once: the row was written first and its receipt is the
   * provider's key, so a call whose answer was lost is answered with the same bill when asked again. A bill no longer open,
   * or past its pay window, is not made. -> the provider's page to pay it on, or null
   */
  async function openBill(id) {
    return locked(async (t) => {
      const [bill] = await t.query('SELECT * FROM billing_charges WHERE tenant_id = $1 AND id = $2 FOR UPDATE', [tenantId(), id]);
      if (!bill || bill.status !== 'open') return null;
      // A bill for a plan or an add-on no longer offered is never made payable (renewals ends it: retireNotOffered).
      if (await billNotOffered(t, bill)) return null;
      if (bill.provider_invoice_id) return bill.provider_url || null;
      if (bill.expires_at && new Date(bill.expires_at) <= at()) return null;
      const customerId = await customerOf(t);
      const made = await provider().createBill({
        customerId, receipt: receiptOf(bill), description: { item: 'Bhava add-on', plan: 'Bhava plan upgrade' }[bill.kind] ?? 'Bhava: WhatsApp, AI and courier costs',
        lines: bill.lines.map((l) => ({ name: l.description, amountPaise: Number(l.totalPaise) })), expireBy: bill.expires_at, notes: { tenant: String(tenantId()) },
      });
      // An unpaid pass-through bill's grace (R9-BILL 2) runs from when it can first be paid.
      const graceDays = Number((await settingsOf(t))?.grace_days ?? 0);
      await t.query(
        `UPDATE billing_charges SET provider_invoice_id = $3, provider_url = $4,
           grace_until = CASE WHEN kind = 'pass_through' THEN COALESCE(grace_until, $5::timestamptz) ELSE grace_until END WHERE tenant_id = $1 AND id = $2`,
        [tenantId(), bill.id, made.id, String(made.shortUrl ?? '').slice(0, 300), iso(new Date(+at() + graceDays * DAY))],
      );
      return made.shortUrl || null;
    });
  }

  /**
   * Ends an open bill so it can no longer be paid: at the provider first (found by its receipt when its id was never
   * stored), then here. A bill the provider has paid, or could not be asked about, stays open: its payment is applied when
   * it comes (webhook or reconcile). -> true once it is cancelled
   */
  async function closeBill(t, bill) {
    try {
      const providerId = bill.provider_invoice_id ?? (await provider().findBill(receiptOf(bill)))?.id ?? null;
      if (providerId) {
        try {
          await provider().cancelBill(providerId);
        } catch (err) {
          if (!(err instanceof ProviderError)) throw err;
          const now = await provider().fetchBill(providerId);
          if (!['cancelled', 'expired'].includes(now?.status)) return false;
        }
      }
    } catch (err) {
      if (!(err instanceof ProviderError)) throw err;
      log.warn('billing.bill_cancel_deferred', { bill: Number(bill.id), kind: err.kind, delivery: err.delivery });
      return false;
    }
    await t.query(`UPDATE billing_charges SET status = 'cancelled', cancelled_at = now() WHERE tenant_id = $1 AND id = $2 AND status = 'open'`, [tenantId(), bill.id]);
    return true;
  }

  /** Grants a bought line once it is paid (M-1): it runs from now, paid through `billedThrough`. -> the line, or null when it ended unpaid */
  async function grant(t, itemId, { billedThrough }) {
    const [row] = await t.query(
      `UPDATE subscription_items SET granted_at = now(), starts_at = now(), billed_through = COALESCE($3::timestamptz, now())
       WHERE tenant_id = $1 AND id = $2 AND granted_at IS NULL AND ends_at IS NULL RETURNING *`,
      [tenantId(), itemId, billedThrough ? iso(billedThrough) : null],
    );
    if (!row) return null;
    const addon = (await addonsByCode(t)).get(row.addon_code);
    if (addon) await switchOn(t, addon, await tenantOf(t));
    return row;
  }

  /**
   * What buying a line now charges, and the period it pays for (M-1): a one-time purchase its price; a monthly one the rest
   * of the plan's current period. With billing_settings.proration 'daily' an add-on or a service is charged for the days
   * left; otherwise, and always for a pack (its units are a whole month's), each month begun is a month charged.
   */
  function firstLine(item, addon, { s, offer, settings, placeOfSupply }) {
    if (item.cycle !== 'monthly') return { line: itemLine(item, addon, { offer, settings, placeOfSupply }), periodEnd: null };
    const months = monthsOf(s.cycle);
    const end = +new Date(s.current_period_end);
    const start = s.current_period_start ? +new Date(s.current_period_start) : end - months * 30 * DAY;
    const left = Math.max(0, end - +at());
    if (settings.proration === 'daily' && item.kind !== 'pack') {
      const full = Number(item.unit_price_paise) * Number(item.quantity) * months;
      const daysInCycle = Math.max(1, Math.round((end - start) / DAY));
      const daysLeft = Math.min(daysInCycle, Math.max(1, Math.ceil(left / DAY)));
      const gross = proratedPaise(full, { rule: 'daily', daysLeft, daysInCycle });
      const discount = offer?.appliesTo === 'plan_and_addons' ? discountFor(gross, offer) : 0;
      return {
        line: taxedLine({
          kind: item.kind, code: item.addon_code, description: `${addon?.name ?? item.addon_code}, ${daysLeft} of ${daysInCycle} days`, sac: settings.sac, quantity: Number(item.quantity),
          unitPaise: Number(item.unit_price_paise), grossPaise: gross, discountPaise: discount, rateBp: settings.tax_rate_bp, sellerState: settings.state_code, placeOfSupply,
        }),
        periodEnd: new Date(end),
      };
    }
    const monthsLeft = Math.min(months, Math.max(1, Math.ceil(left / ((end - start) / months))));
    return { line: itemLine(item, addon, { offer, settings, placeOfSupply, months: monthsLeft }), periodEnd: new Date(end) };
  }

  /**
   * Queues one line with the provider for the next charge, under the business's billing lock (atk-money-1). The provider
   * cannot make "find the line by its key, else add it" one step (Razorpay add-ons take no idempotency header), so two
   * callers at once would each add a line. Under the lock the line is read again: one another caller queued, a charge
   * billed, or a removal ended since the caller read it is left alone. The same key always answers the same line, so a
   * retry after a lost answer never doubles it.
   * `since` is the earliest the provider can have made a line with this key (money-6): the item's creation for its first
   * charge, the start of the queueing window for a renewal. The provider's repeat check looks no further back.
   */
  async function queueItem(item, key, { settings, months, since = item.created_at }) {
    return locked(async (t) => {
      const s = await subOf(t);
      if (!s?.provider_subscription_id || s.status === 'cancelled') return null;
      // Still waiting to be queued, as the caller saw it; a line removed or ended in the meantime (ends_at set, compared with
      // nothing: now() is this transaction's start, from before it waited on the lock) is never queued (money-4). The caller
      // saw billed_through through the driver, which keeps milliseconds and drops the microseconds Postgres stores, so the
      // check is made at that resolution: an exact match on a value set by SQL (now(), a period copied from the provider's
      // row) would never hold, and the line would never be charged again.
      const [now] = await t.query(
        `SELECT * FROM subscription_items WHERE tenant_id = $1 AND id = $2 AND provider_item_id IS NULL AND date_trunc('milliseconds', billed_through) IS NOT DISTINCT FROM $3::timestamptz
           AND ends_at IS NULL AND granted_at IS NOT NULL`,
        [tenantId(), item.id, iso(item.billed_through)],
      );
      if (!now) return null;
      const addons = await addonsByCode(t);
      const offer = asOffer(await offerRow(t, s.offer_code));
      const buyer = await buyerOf(t, settings);
      const line = itemLine(now, addons.get(now.addon_code), { offer, settings, placeOfSupply: buyer.stateCode, months });
      if (line.totalPaise <= 0) {
        await t.query('UPDATE subscription_items SET provider_item_id = $3 WHERE tenant_id = $1 AND id = $2 AND provider_item_id IS NULL', [tenantId(), now.id, `free:${now.id}`]);
        return null;
      }
      const added = await provider().addCharge(s.provider_subscription_id, { name: line.description, amountPaise: line.totalPaise, quantity: 1, idempotencyKey: key, since });
      await t.query('UPDATE subscription_items SET provider_item_id = $3 WHERE tenant_id = $1 AND id = $2 AND provider_item_id IS NULL', [tenantId(), now.id, added.id]);
      return added.id;
    });
  }

  /**
   * A removed or never-paid line's charge still waiting at the provider is taken back (money-4, money-10): by its id, or by
   * its first key when that answer was lost. Done, the line is marked `free:<id>` (nothing to charge), so nothing queues or
   * invoices it again. A provider that already charged it refuses; the charge's invoice then carries it (applyCharge). A
   * failure is left for the renewals job, which tries again. -> true once nothing is pending
   */
  async function dropPending(item, s) {
    // Under the billing lock, on the line as it is now: removeItem, endUnpaid, endWithSubscription and the renewals job can
    // each reach the same line, and only the first may ask the provider; the others find it marked free:<id> (r6-money).
    return locked(async (t) => {
      const [line] = await t.query('SELECT * FROM subscription_items WHERE tenant_id = $1 AND id = $2 AND ends_at IS NOT NULL', [tenantId(), item.id]);
      if (!line) return true;
      const pid = line.provider_item_id;
      if (pid?.startsWith('free:')) return true;
      if (!line.granted_at) {
        // A purchase that ended before it was paid (M-1): its bill is ended so it can no longer be paid. One the provider has
        // already paid stays open; its payment is applied when it comes, and ops is told the line had ended (applyBill).
        const [bill] = await t.query(`SELECT * FROM billing_charges WHERE tenant_id = $1 AND item_id = $2 AND status = 'open' FOR UPDATE`, [tenantId(), line.id]);
        if (bill && !(await closeBill(t, bill))) return false;
        await t.query('UPDATE subscription_items SET provider_item_id = $3 WHERE tenant_id = $1 AND id = $2 AND provider_item_id IS NULL', [tenantId(), line.id, `free:${line.id}`]);
        return true;
      }
      if (!pid && line.billed_through) return true; // charged already, and nothing queued since
      if (s?.provider_subscription_id) {
        try {
          await provider().removeCharge(s.provider_subscription_id, pid ? { addonId: pid } : { idempotencyKey: `item:${line.id}:first`, since: line.created_at });
        } catch (err) {
          if (!(err instanceof ProviderError)) throw err;
          log.warn('billing.drop_deferred', { item: Number(line.id), kind: err.kind, delivery: err.delivery });
          return false;
        }
      }
      await t.query('UPDATE subscription_items SET provider_item_id = $3 WHERE tenant_id = $1 AND id = $2 AND provider_item_id IS NOT DISTINCT FROM $4', [tenantId(), line.id, `free:${line.id}`, pid ?? null]);
      return true;
    });
  }

  /** Lines that ended with a charge still pending at the provider: removed ones, and never-paid ones of an ending subscription. */
  const pendingEnded = (q) => q.query(
    `SELECT * FROM subscription_items WHERE tenant_id = $1 AND ends_at IS NOT NULL
       AND ((provider_item_id IS NOT NULL AND provider_item_id NOT LIKE 'free:%') OR (provider_item_id IS NULL AND billed_through IS NULL)) ORDER BY id`,
    [tenantId()],
  );

  async function addItem({ code, quantity = 1, requestKey }, user) {
    const settings = await settingsOf(db);
    const [addon] = await db.query('SELECT * FROM addons WHERE code = $1 AND active', [code]);
    if (!addon) throw new ApiError('validation_failed', 'Choose an add-on.', { fields: { code: 'Choose an add-on' } });
    if (!addon.many && quantity !== 1) throw new ApiError('validation_failed', 'You can have one of these.', { fields: { quantity: 'Only one' } });
    needSettings(settings);
    let created;
    try {
      created = await locked(async (t) => {
        const [again] = await t.query('SELECT * FROM subscription_items WHERE tenant_id = $1 AND request_key = $2', [tenantId(), requestKey]);
        if (again) {
          if (again.addon_code !== addon.code || Number(again.quantity) !== quantity) throw new ApiError('conflict', 'That request was already used for something else.', { reason: 'request_key' });
          // A purchase still unpaid of an add-on no longer offered is not answered with its checkout: it is ended below.
          // One paid (held) stays as it is and is answered.
          if (!addon.offered && !again.granted_at && !again.ends_at) return { row: again, fresh: false, retire: true };
          return { row: again, fresh: false };
        }
        // A new purchase only of an offered add-on; an item already held keeps running, and a repeated request answers it.
        if (!addon.offered) throw notOffered('add-on');
        const tenant = await tenantOf(t);
        const s = await subOf(t, { forUpdate: true });
        const items = await runningItems(t);
        const why = await unavailable(t, addon, { tenant, settings, items });
        if (why === 'needs_plan') throw planOff(addon.feature ?? addon.code, { reason: 'needs_plan', plan: addon.min_plan });
        if (why === 'included') throw new ApiError('conflict', 'Your plan already includes this.', { reason: 'included' });
        if (why === 'already_has') throw new ApiError('conflict', 'You already have this.', { reason: 'already_has' });
        if (!s?.provider_subscription_id || s.status === 'cancelled') throw new ApiError('conflict', 'Pick a paid plan first.', { reason: 'needs_subscription' });
        if (s.status === 'suspended') throw new ApiError('conflict', 'Pay what is due first.', { reason: 'suspended' });
        // A monthly line renews with the subscription's charges, so only on a paid subscription that has one coming (money-10).
        if (!s.current_period_end) throw new ApiError('conflict', 'Finish paying for your plan first.', { reason: 'needs_subscription' });
        if (s.next_plan === 'free') throw new ApiError('conflict', 'Your plan ends when this period does, so nothing more can be added.', { reason: 'ending' });
        if (!addon.many) {
          // The same add-on already being bought: its bill is the one to pay.
          const [waiting] = await t.query('SELECT * FROM subscription_items WHERE tenant_id = $1 AND addon_code = $2 AND granted_at IS NULL AND ends_at IS NULL', [tenantId(), addon.code]);
          if (waiting) return { row: waiting, fresh: false };
        }
        if (addon.cycle === 'monthly' && +new Date(s.current_period_end) - +at() < PAY_WINDOW_MS + RENEWAL_MARGIN_MS) {
          throw new ApiError('conflict', 'Your plan renews within the next two hours. Add this after it renews.', { reason: 'renewing' });
        }
        // Charged now, on its own bill, and granted only once that is paid (M-1, user decision 2026-11-30).
        const [row] = await t.query(
          `INSERT INTO subscription_items (tenant_id, subscription_id, addon_code, kind, quantity, unit_price_paise, cycle, created_by, request_key, granted_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, NULL) RETURNING *`,
          [tenantId(), s.id, addon.code, addon.kind, quantity, addon.price_paise, addon.cycle, `user:${user.id}`, requestKey],
        );
        const buyer = await buyerOf(t, settings);
        const placeOfSupply = buyer.stateCode || settings.state_code;
        const { line, periodEnd } = firstLine(row, addon, { s, offer: asOffer(await offerRow(t, s.offer_code)), settings, placeOfSupply });
        await writeAudit(t, { actor: `user:${user.id}`, action: 'billing.item_added', target: `item:${row.id}`, details: { code: addon.code, quantity, chargePaise: line.totalPaise } });
        if (line.totalPaise <= 0) {
          // Nothing to pay (an offer took it all): granted now.
          await grant(t, row.id, { billedThrough: periodEnd });
          return { row, fresh: true, granted: true };
        }
        await t.query(
          `INSERT INTO billing_charges (tenant_id, kind, charge_key, item_id, amount_paise, lines, place_of_supply, period_end, expires_at)
           VALUES ($1, 'item', $2, $3, $4, $5::jsonb, $6, $7::timestamptz, $8::timestamptz)`,
          [tenantId(), `item:${row.id}`, row.id, line.totalPaise, JSON.stringify([line]), placeOfSupply, periodEnd ? iso(periodEnd) : null, iso(+at() + PAY_WINDOW_MS)],
        );
        return { row, fresh: true };
      });
    } catch (err) {
      throw providerFailure(err);
    }
    if (created.retire) {
      await endNotOfferedItem(created.row.id, `user:${user.id}`);
      throw notOffered('add-on');
    }
    if (created.granted && addon.kind === 'pack') await Promise.resolve(ctx.compliance?.releaseDmLimit?.()).catch((err) => reportError(err, { msg: 'billing.release_dm_limit' }));
    // The provider's page to pay on. With its answer lost the purchase waits unpaid; the same request again asks with the same receipt.
    const [bill] = await db.query(`SELECT id FROM billing_charges WHERE tenant_id = $1 AND item_id = $2 AND status = 'open'`, [tenantId(), created.row.id]);
    let checkoutUrl = null;
    if (bill) {
      try {
        checkoutUrl = await openBill(bill.id);
      } catch (err) {
        throw providerFailure(err);
      }
    }
    const addons = await addonsByCode(db);
    const [row] = await db.query('SELECT * FROM subscription_items WHERE tenant_id = $1 AND id = $2', [tenantId(), created.row.id]);
    return { item: toItem(row, addons), checkoutUrl };
  }

  async function removeItem(id, user) {
    let removed = null;
    const done = await locked(async (t) => {
      // A line is removed once: "not removed yet" is ends_at IS NULL, never a comparison with now(). In Postgres now() is the
      // transaction's start, and every caller's transaction starts before it waits on the billing lock, so a caller that began
      // before the winner saw the winner's ends_at (the winner's now()) as still ahead and removed the line again (r6-money).
      const [item] = await t.query('SELECT * FROM subscription_items WHERE tenant_id = $1 AND id = $2 AND ends_at IS NULL FOR UPDATE', [tenantId(), id]);
      if (!item) return null;
      if (item.cycle === 'one_time') throw new ApiError('conflict', 'A one-time purchase can’t be removed. Ask us if something went wrong.', { reason: 'one_time' });
      const s = await subOf(t);
      // A paid period runs to its end; with nothing paid yet it ends now.
      const end = s?.current_period_end && new Date(s.current_period_end) > at() && item.billed_through ? s.current_period_end : null;
      const claimed = await t.query(
        'UPDATE subscription_items SET ends_at = GREATEST(starts_at, COALESCE($3::timestamptz, now())) WHERE tenant_id = $1 AND id = $2 AND ends_at IS NULL RETURNING id',
        [tenantId(), id, end ? iso(end) : null],
      );
      if (!claimed.length) return null;
      await switchOffEnded(t);
      await writeAudit(t, { actor: `user:${user.id}`, action: 'billing.item_removed', target: `item:${id}`, details: { code: item.addon_code } });
      removed = { item, s };
      return true;
    });
    if (!done) throw new ApiError('not_found');
    // Whatever is waiting at the provider for this line is taken back: removed is never charged again (money-4).
    const [now] = await db.query('SELECT * FROM subscription_items WHERE tenant_id = $1 AND id = $2', [tenantId(), id]);
    if (now) await dropPending(now, removed.s);
  }

  /** Whether an open bill is for a plan or an add-on the owner's screens no longer offer (migration 1053). */
  async function billNotOffered(q, bill) {
    if (bill.kind === 'plan') return !(await planOf(q, bill.plan_code))?.offered;
    if (bill.kind !== 'item') return false;
    const [row] = await q.query('SELECT a.offered FROM subscription_items i JOIN addons a ON a.code = i.addon_code WHERE i.tenant_id = $1 AND i.id = $2', [tenantId(), bill.item_id]);
    return row ? !row.offered : false;
  }

  /**
   * Ends a purchase not yet paid of an add-on that is no longer offered: it can no longer be paid (its bill is cancelled at
   * the provider and here, dropPending). A paid one is never touched. -> true when it was ended
   */
  async function endNotOfferedItem(id, actor) {
    const ended = await locked(async (t) => {
      const [row] = await t.query(
        `UPDATE subscription_items i SET ends_at = GREATEST(i.starts_at, now()) FROM addons a
         WHERE i.tenant_id = $1 AND i.id = $2 AND a.code = i.addon_code AND NOT a.offered AND i.granted_at IS NULL AND i.ends_at IS NULL RETURNING i.*`,
        [tenantId(), id],
      );
      if (row) await writeAudit(t, { actor, action: 'billing.items_ended', target: `item:${row.id}`, details: { items: [Number(row.id)], reason: 'not_offered' } });
      return row ?? null;
    });
    if (!ended) return false;
    await dropPending(ended, await subOf(db));
    return true;
  }

  /**
   * Nothing that is no longer offered can still be paid (migration 1053; the Platform Console may stop offering more later).
   * What was started while it was offered and is not paid yet is ended: an upgrade bill waiting for its payment, a purchase
   * of an add-on waiting for its payment, and a first subscription never paid. A move to a hidden plan scheduled for the
   * period's end is called off: the business stays on its own plan. What is paid stays as it is, and so does a business on
   * a hidden plan itself. Run by renewals; each business on its own, a failure left for the next run. -> how many were ended
   */
  async function retireNotOffered(done) {
    const actor = 'billing';
    let ended = 0;
    const each = async (rows, msg, fn) => {
      for (const row of rows) {
        try {
          if (await withTenant(row.tenant_id, () => fn(row))) ended += 1;
        } catch (err) {
          done.failed += 1;
          reportError(err, { msg, tenantId: row.tenant_id });
        }
      }
    };
    const bills = await platformDb.query(
      `SELECT c.tenant_id, c.id FROM billing_charges c JOIN plans p ON p.code = c.plan_code WHERE c.kind = 'plan' AND c.status = 'open' AND NOT p.offered ORDER BY c.id`,
    );
    await each(bills, 'billing.retire_bill_failed', ({ id }) => locked(async (t) => {
      const [bill] = await t.query(`SELECT * FROM billing_charges WHERE tenant_id = $1 AND id = $2 AND status = 'open' FOR UPDATE`, [tenantId(), id]);
      if (!bill || !(await billNotOffered(t, bill)) || !(await closeBill(t, bill))) return false;
      await writeAudit(t, { actor, action: 'billing.upgrade_cancelled', target: `bill:${bill.id}`, details: { plan: bill.plan_code, cycle: bill.plan_cycle, reason: 'not_offered' } });
      return true;
    }));
    const items = await platformDb.query(
      `SELECT i.tenant_id, i.id FROM subscription_items i JOIN addons a ON a.code = i.addon_code WHERE i.granted_at IS NULL AND i.ends_at IS NULL AND NOT a.offered ORDER BY i.id`,
    );
    await each(items, 'billing.retire_item_failed', ({ id }) => endNotOfferedItem(id, actor));
    const firsts = await platformDb.query(
      `SELECT s.tenant_id FROM subscriptions s JOIN plans p ON p.code = s.plan JOIN tenants t ON t.id = s.tenant_id
       WHERE s.status = ANY($1::text[]) AND s.provider_subscription_id IS NOT NULL AND s.current_period_end IS NULL AND NOT p.offered AND s.plan <> t.plan
       ORDER BY s.tenant_id`,
      [LIVE],
    );
    await each(firsts, 'billing.retire_subscription_failed', async () => {
      const cancelled = await locked(async (t) => {
        const s = await subOf(t, { forUpdate: true });
        const tNow = await tenantOf(t);
        if (!s?.provider_subscription_id || !LIVE.includes(s.status) || s.current_period_end || s.plan === tNow.plan || (await planOf(t, s.plan))?.offered) return false;
        // Never paid: the offer place it held goes back (M-8), and the provider's subscription is cancelled (settleProviderCancel).
        if (s.offer_code) await t.query('SELECT release_offer_hold($1, false)', [s.offer_code]);
        await t.query(
          `UPDATE subscriptions SET status = 'cancelled', cancelled_at = now(), next_plan = NULL, next_cycle = NULL, offer_code = NULL,
             provider_cancel_pending = provider_subscription_id, updated_at = now() WHERE id = $1`,
          [s.id],
        );
        await writeAudit(t, { actor, action: 'billing.change', target: 'plan', details: { from: s.plan, to: tNow.plan, effective: 'now', reason: 'not_offered' } });
        return true;
      });
      if (cancelled) await settleProviderCancel();
      return cancelled;
    });
    const scheduled = await platformDb.query(
      `SELECT s.tenant_id, s.plan, s.cycle FROM subscriptions s JOIN plans p ON p.code = s.next_plan
       WHERE s.status = ANY($1::text[]) AND s.provider_subscription_id IS NOT NULL AND s.next_plan <> 'free' AND s.next_plan <> s.plan AND NOT p.offered
       ORDER BY s.tenant_id`,
      [LIVE],
    );
    // Back to the plan the business is on, as the owner asking for it would (change: the provider's plan for it from the
    // next cycle, and next_plan cleared).
    await each(scheduled, 'billing.retire_next_plan_failed', async ({ plan: own, cycle }) => {
      await change({ plan: own, cycle }, { actor });
      return true;
    });
    return ended;
  }

  /**
   * The business scheduled its move to Free: the provider will charge nothing more, so every line not yet paid for ends now
   * and its pending provider charge is taken back (money-10). Paid lines run to the end of what is paid.
   */
  async function endUnpaid(actor) {
    const ended = await locked(async (t) => {
      const rows = await t.query(
        `UPDATE subscription_items SET ends_at = GREATEST(starts_at, now()) WHERE tenant_id = $1 AND billed_through IS NULL AND ends_at IS NULL RETURNING *`,
        [tenantId()],
      );
      if (rows.length) {
        await switchOffEnded(t);
        await writeAudit(t, { actor, action: 'billing.items_ended', target: 'plan', details: { items: rows.map((r) => Number(r.id)), reason: 'moving_to_free_unpaid' } });
      }
      return rows;
    });
    const s = await subOf(db);
    for (const item of ended) await dropPending(item, s);
    return ended.length;
  }

  /**
   * A cancelled subscription charges nothing more, so the lines it charged end with it (money-10): a recurring line runs to
   * the end of the period already paid for (when still ahead) and a line never paid for ends now, its charge still waiting
   * at the provider taken back. A one-time purchase already paid for stays. Features of lines that have ended are switched
   * off. Called where a subscription is cancelled, and by renewals for cancelled ones, so a paid period that ends later is
   * switched off then. Does nothing while the subscription is not cancelled. -> how many lines it ended
   */
  async function endWithSubscription(actor = 'billing') {
    const ended = await locked(async (t) => {
      const s = await subOf(t, { forUpdate: true });
      if (!s || s.status !== 'cancelled') return null;
      const paidUntil = s.current_period_end && new Date(s.current_period_end) > at() ? iso(s.current_period_end) : null;
      const rows = await t.query(
        `UPDATE subscription_items SET ends_at = GREATEST(starts_at, CASE WHEN billed_through IS NOT NULL AND $2::timestamptz IS NOT NULL THEN $2::timestamptz ELSE now() END)
         WHERE tenant_id = $1 AND ends_at IS NULL AND NOT (cycle = 'one_time' AND billed_through IS NOT NULL) RETURNING *`,
        [tenantId(), paidUntil],
      );
      await switchOffEnded(t);
      if (rows.length) await writeAudit(t, { actor, action: 'billing.items_ended', target: 'plan', details: { items: rows.map((r) => Number(r.id)), reason: 'subscription_cancelled' } });
      return { s, rows };
    });
    if (!ended) return 0;
    for (const item of ended.rows) if (!item.billed_through) await dropPending(item, ended.s);
    return ended.rows.length;
  }

  // ---- invoices ----

  const toLine = (l) => ({
    kind: l.kind, code: l.code, description: l.description, quantity: Number(l.quantity), unitPaise: Number(l.unit_paise), grossPaise: Number(l.gross_paise), discountPaise: Number(l.discount_paise),
    taxablePaise: Number(l.taxable_paise), rateBp: Number(l.rate_bp), cgstPaise: Number(l.cgst_paise), sgstPaise: Number(l.sgst_paise), igstPaise: Number(l.igst_paise),
  });
  async function toInvoices(q, rows) {
    if (!rows.length) return [];
    const ids = rows.map((r) => Number(r.id));
    const lines = await q.query('SELECT * FROM bhava_invoice_lines WHERE tenant_id = $1 AND invoice_id = ANY($2::bigint[]) ORDER BY invoice_id, position', [tenantId(), ids]);
    const paid = new Set((await q.query(`SELECT invoice_id FROM billing_payments WHERE tenant_id = $1 AND status = 'captured' AND invoice_id = ANY($2::bigint[])`, [tenantId(), ids])).map((r) => Number(r.invoice_id)));
    return rows.map((r) => ({
      id: Number(r.id), docType: r.doc_type, number: r.number, issuedAt: iso(r.issued_at), periodStart: day(r.period_start), periodEnd: day(r.period_end),
      originalInvoiceId: n(r.original_invoice_id), taxablePaise: Number(r.taxable_paise), cgstPaise: Number(r.cgst_paise), sgstPaise: Number(r.sgst_paise), igstPaise: Number(r.igst_paise),
      totalPaise: Number(r.total_paise), paid: paid.has(Number(r.id)), hasFile: Boolean(r.file_key), lines: lines.filter((l) => Number(l.invoice_id) === Number(r.id)).map(toLine),
    }));
  }
  const readCursor = (cursor) => {
    if (!cursor) return null;
    const value = Buffer.from(cursor, 'base64url').toString();
    if (!/^\d{1,18}$/.test(value)) throw new ApiError('validation_failed', 'That page link has expired. Go back to the first page.', { fields: { cursor: 'Invalid cursor' } });
    return value;
  };
  const invoices = {
    async list({ cursor, limit = 25 } = {}, q = db) {
      const rows = await q.query('SELECT * FROM bhava_invoices WHERE tenant_id = $1 AND ($2::bigint IS NULL OR id < $2::bigint) ORDER BY id DESC LIMIT $3', [tenantId(), readCursor(cursor), limit + 1]);
      const shown = rows.slice(0, limit);
      return { items: await toInvoices(q, shown), nextCursor: rows.length > limit ? Buffer.from(String(shown.at(-1).id)).toString('base64url') : null };
    },
    async row(id, q = db) {
      return (await q.query('SELECT * FROM bhava_invoices WHERE tenant_id = $1 AND id = $2', [tenantId(), id]))[0] ?? null;
    },
    async get(id, q = db) {
      const row = await invoices.row(id, q);
      return row ? (await toInvoices(q, [row]))[0] : null;
    },
    lines: (id, q = db) => q.query('SELECT * FROM bhava_invoice_lines WHERE tenant_id = $1 AND invoice_id = $2 ORDER BY position', [tenantId(), id]),
  };

  // ---- what the provider's events do (webhooks.js decides which business and which of these) ----

  /** The last time an event changed this business's subscription, from the events already worked (stale events change nothing). */
  async function lastApplied(business) {
    const [row] = await platformDb.query(
      `SELECT max((payload->>'createdAt')::bigint) AS at FROM provider_webhook_events
       WHERE provider = 'razorpay' AND scope = 'billing' AND tenant_id = $1 AND status = 'processed' AND outcome = 'processed' AND event_type NOT LIKE 'invoice.%'`,
      [business],
    );
    return row?.at === null || row?.at === undefined ? null : Number(row.at) * 1000;
  }
  const stale = (eventAtMs, lastMs) => lastMs !== null && eventAtMs !== null && eventAtMs < lastMs;

  async function recordPayment(t, { s, payment, status, invoiceId = null }) {
    const [row] = await t.query(
      `INSERT INTO billing_payments (tenant_id, provider, provider_payment_id, provider_subscription_id, provider_invoice_id, amount_paise, status, method, failure_code, invoice_id, paid_at)
       VALUES ($1, 'razorpay', $2, $3, $4, $5, $6, $7, $8, $9, $10::timestamptz) RETURNING id`,
      [tenantId(), payment.id, s.provider_subscription_id, payment.invoiceId ?? null, payment.amountPaise ?? 0, status, payment.method ?? '', payment.errorCode ?? '', invoiceId,
        status === 'captured' ? iso(payment.createdAt ? payment.createdAt * 1000 : at()) : null],
    );
    return row;
  }
  const seenPayment = async (t, id) => Boolean((await t.query(`SELECT 1 FROM billing_payments WHERE tenant_id = $1 AND provider = 'razorpay' AND provider_payment_id = $2`, [tenantId(), id]))[0]);

  /**
   * Whether Razorpay charged this queued add-on line on the subscription invoice `invoiceId` (M5), read from the add-on
   * itself. An add-on Razorpay does not know, or a payment that names no invoice, is not a match: never a guess. A provider
   * that cannot be asked fails the charge, which is tried again (webhook retry, reconcile).
   */
  async function chargedOn(item, invoiceId) {
    if (!invoiceId) return false;
    try {
      return (await provider().fetchAddon(item.provider_item_id))?.invoiceId === invoiceId;
    } catch (err) {
      if (!(err instanceof ProviderError) || ![400, 404].includes(err.status)) throw err;
      log.warn('billing.addon_unknown', { item: Number(item.id), status: err.status });
      return false;
    }
  }

  /**
   * subscription.charged: one billing_payments row and one invoice per provider payment id (F-51), whatever the order or the
   * number of deliveries. The invoice carries the plan for the period paid, each add-on line Razorpay charged on it, and the
   * pass-through charges waiting, each with its count. A charge older than the state already applied still records its
   * payment and invoice, and changes no status.
   */
  async function applyCharge({ ev, planInfo, eventAtMs, lastMs }) {
    const business = tenantId();
    const settings = await settingsOf(db);
    if (!complete(settings)) {
      const err = new Error('Bhava’s legal name, state and SAC are not set: no invoice can be issued');
      err.code = 'billing_not_ready';
      throw err;
    }
    const markKey = await markKeyFor(ev.payment);
    const outcome = await locked(async (t) => {
      const s = await subOf(t, { forUpdate: true });
      if (!s) return { outcome: 'unknown_subscription' };
      if (await seenPayment(t, ev.payment.id)) return { outcome: 'duplicate' };
      const buyer = await buyerOf(t, settings);
      const pos = buyer.stateCode || settings.state_code;
      const offer = asOffer(await offerRow(t, s.offer_code));
      const periodStart = ev.subscription?.currentStart ? day(ev.subscription.currentStart * 1000) : null;
      const periodEnd = ev.subscription?.currentEnd ? day(ev.subscription.currentEnd * 1000) : null;
      const months = monthsOf(planInfo?.cycle ?? s.cycle);
      const addons = await addonsByCode(t);
      const lines = [];
      if (planInfo && planInfo.plan_code !== 'free') lines.push(await planLine(t, { plan: planInfo.plan_code, cycle: planInfo.cycle, offer, settings, placeOfSupply: pos, periodStart, periodEnd }));
      // Only the add-on lines Razorpay charged on this payment's own invoice (M5): a line still waiting there, or charged on
      // another invoice, is not on this one, whatever order the payments come in. It stays queued for the charge that takes it.
      const waitingLines = await t.query(`SELECT * FROM subscription_items WHERE tenant_id = $1 AND provider_item_id IS NOT NULL AND provider_item_id NOT LIKE 'free:%' ORDER BY id`, [business]);
      const queued = [];
      for (const item of waitingLines) if (await chargedOn(item, ev.payment.invoiceId)) queued.push(item);
      for (const item of queued) lines.push(itemLine(item, addons.get(item.addon_code), { offer, settings, placeOfSupply: pos, months }));
      // Pass-through rows queued on this subscription before M-2 (renewals used to ask the provider to add them to the next
      // charge), one line per kind and month, as they were asked for. Since M-2 they go on their own bill (billing_charge_id).
      const passing = await t.query(
        `SELECT kind, period, array_agg(id ORDER BY id) AS ids, sum(amount_paise)::bigint AS amount, sum(quantity)::bigint AS quantity FROM pass_through_charges
         WHERE tenant_id = $1 AND collected_by = 'invoice' AND invoice_id IS NULL AND queued_at IS NOT NULL AND billing_charge_id IS NULL AND kind = ANY($2::text[]) GROUP BY kind, period ORDER BY period, kind`,
        [business, Object.keys(INVOICED_PASS_THROUGH)],
      );
      for (const charge of passing) {
        lines.push(taxedLine({
          kind: 'pass_through', code: charge.kind, description: `${INVOICED_PASS_THROUGH[charge.kind].label} at cost, ${String(day(charge.period)).slice(0, 7)}`, sac: settings.sac,
          quantity: Number(charge.quantity), unitPaise: 0, grossPaise: Number(charge.amount), rateBp: settings.tax_rate_bp, sellerState: settings.state_code, placeOfSupply: pos,
        }));
      }
      const expected = totalsOf(lines).totalPaise;
      let invoice = null;
      if (lines.length) {
        invoice = await issue(t, { sourceRef: `charge:${ev.payment.id}`, lines, settings, buyer, placeOfSupply: pos, periodStart, periodEnd });
        if (queued.length) {
          // A removed line keeps its end: if the provider charged it before it could be taken back, ops credits it (below).
          await t.query(
            `UPDATE subscription_items SET provider_item_id = NULL, billed_through = $3::timestamptz
             WHERE tenant_id = $1 AND id = ANY($2::bigint[])`,
            [business, queued.map((i) => Number(i.id)), iso(ev.subscription?.currentEnd ? ev.subscription.currentEnd * 1000 : at())],
          );
        }
        if (passing.length) await t.query('UPDATE pass_through_charges SET invoice_id = $3 WHERE tenant_id = $1 AND id = ANY($2::bigint[])', [business, passing.flatMap((c) => c.ids.map(Number)), invoice.id]);
      }
      // The payment method is noted before any plan change of this charge, so a method shared with the referrer blocks the referral before it is credited (F-129).
      await notePaymentMethod(t, { tenantId: business, fingerprint: ev.payment.methodMark, key: markKey });
      await recordPayment(t, { s, payment: ev.payment, status: 'captured', invoiceId: invoice?.id ?? null });
      // Paid: the offer place held for this business becomes its own (M-8). Already given back and none left, the charge
      // was still at the offer price, so the invoice says so and ops decides.
      let offerFull = null;
      if (s.offer_code && !(await t.query('SELECT confirm_offer($1) AS ok', [s.offer_code]))[0].ok) offerFull = s.offer_code;

      let resumed = false;
      if (!stale(eventAtMs, lastMs)) {
        const start = ev.subscription?.currentStart ? iso(ev.subscription.currentStart * 1000) : null;
        const end = ev.subscription?.currentEnd ? iso(ev.subscription.currentEnd * 1000) : null;
        // The scheduled change is applied by a charge for exactly that plan and cycle: a monthly retry of the same plan is not it.
        const moves = s.next_plan && s.next_plan !== 'free' && planInfo && planInfo.plan_code === s.next_plan && planInfo.cycle === (s.next_cycle ?? s.cycle);
        await t.query(
          `UPDATE subscriptions SET status = 'active', grace_until = NULL, suspended_at = NULL,
             current_period_start = CASE WHEN $2::timestamptz IS NOT NULL AND (current_period_end IS NULL OR $3::timestamptz >= current_period_end) THEN $2::timestamptz ELSE current_period_start END,
             current_period_end = CASE WHEN $3::timestamptz IS NOT NULL AND (current_period_end IS NULL OR $3::timestamptz >= current_period_end) THEN $3::timestamptz ELSE current_period_end END,
             plan = CASE WHEN $4 THEN next_plan ELSE plan END, cycle = CASE WHEN $4 THEN COALESCE(next_cycle, cycle) ELSE cycle END,
             next_plan = CASE WHEN $4 THEN NULL ELSE next_plan END, next_cycle = CASE WHEN $4 THEN NULL ELSE next_cycle END, updated_at = now()
           WHERE id = $1`,
          [s.id, start, end, Boolean(moves)],
        );
        if (s.status === 'suspended' || s.status === 'grace' || s.status === 'past_due') {
          resumed = await releaseSends(t);
          if (s.status === 'suspended') await tell(t, { kind: 'billing.resumed', key: `billing:resumed:${ev.payment.id}`, data: { subscriptionId: Number(s.id) }, message: 'Your payment went through. Bhava is sending again.' });
        }
      }
      await writeAudit(t, { actor: 'billing', action: 'billing.charged', target: invoice ? `invoice:${invoice.id}` : 'payment', details: { amountPaise: ev.payment.amountPaise ?? 0, invoice: invoice?.number ?? null } });
      const removedCharged = queued.filter((i) => i.ends_at).map((i) => Number(i.id));
      return { outcome: 'processed', resumed, removedCharged, offerFull, mismatch: expected !== Number(ev.payment.amountPaise ?? 0) ? { expected, got: Number(ev.payment.amountPaise) } : null, invoiceId: invoice?.id ?? null };
    });
    if (outcome.removedCharged?.length) {
      await opsAlert(platformDb, { tenantId: business, kind: 'billing.removed_item_charged', message: `A Bhava charge included ${outcome.removedCharged.length} add-on line(s) the business had removed before it could be taken back (invoice ${outcome.invoiceId}). Issue a credit note.`, target: `invoice:${outcome.invoiceId}`, dedupeKey: `billing-removed:${outcome.invoiceId}` });
    }
    if (outcome.offerFull) {
      await opsAlert(platformDb, { tenantId: business, kind: 'billing.offer_full', message: `A business paid at the ${outcome.offerFull} offer price after its held place was given back, and no place is left (invoice ${outcome.invoiceId}). Keep the offer for it or move its subscription to the full price.`, target: `invoice:${outcome.invoiceId}`, dedupeKey: `billing-offer-full:${business}:${outcome.offerFull}` });
    }
    if (outcome.mismatch) {
      log.warn('billing.amount_mismatch', { tenantId: business, invoice: outcome.invoiceId, expected: outcome.mismatch.expected, got: outcome.mismatch.got });
      await opsAlert(platformDb, { tenantId: business, kind: 'billing.amount_mismatch', message: `A Bhava charge of ${outcome.mismatch.got} paise does not match the ${outcome.mismatch.expected} paise its invoice lists (invoice ${outcome.invoiceId}). Check it and issue a credit note if needed.`, target: `invoice:${outcome.invoiceId}`, dedupeKey: `billing-mismatch:${outcome.invoiceId}` });
    }
    if (outcome.outcome === 'processed') {
      await syncPlan(business);
      await syncStatus(business);
    }
    if (outcome.resumed) await switchesChanged();
    return outcome.outcome;
  }

  /**
   * invoice.paid for one of our one-off bills (M-1, M-2): one billing_payments row and one invoice per provider payment id,
   * whatever the order or the number of deliveries (webhook and reconcile share it). The invoice is the lines the bill was
   * made with, so it lists what the provider took. A purchase is granted now; a pass-through bill marks its cost rows billed.
   * A purchase that ended before its payment came is not granted, and ops is told to refund it.
   */
  async function applyBill({ ev }) {
    const business = tenantId();
    const settings = await settingsOf(db);
    if (!complete(settings)) throw billingNotReady();
    const markKey = await markKeyFor(ev.payment);
    const out = await locked(async (t) => {
      const [bill] = await t.query('SELECT * FROM billing_charges WHERE tenant_id = $1 AND provider_invoice_id = $2 FOR UPDATE', [business, ev.invoice?.id ?? '']);
      if (!bill) return { outcome: 'unknown_bill' };
      if (await seenPayment(t, ev.payment.id)) return { outcome: 'duplicate' };
      const buyer = await buyerOf(t, settings);
      const lines = bill.lines.map((l) => ({ ...l, periodStart: l.periodStart ?? null, periodEnd: l.periodEnd ?? null }));
      const invoice = await issue(t, { sourceRef: `charge:${ev.payment.id}`, lines, settings, buyer, placeOfSupply: bill.place_of_supply || buyer.stateCode || settings.state_code });
      await notePaymentMethod(t, { tenantId: business, fingerprint: ev.payment.methodMark, key: markKey });
      await recordPayment(t, { s: { provider_subscription_id: null }, payment: { ...ev.payment, invoiceId: ev.invoice.id }, status: 'captured', invoiceId: invoice.id });
      const paidTwice = bill.status === 'paid';
      let endedUnpaid = false;
      let granted = null;
      let upgraded = false;
      let upgradeLate = false;
      let lifted = false;
      let released = false;
      if (!paidTwice) {
        await t.query(`UPDATE billing_charges SET status = 'paid', provider_payment_id = $3, invoice_id = $4, paid_at = now() WHERE tenant_id = $1 AND id = $2`, [business, bill.id, ev.payment.id, invoice.id]);
        if (bill.kind === 'item') {
          granted = await grant(t, bill.item_id, { billedThrough: bill.period_end });
          endedUnpaid = !granted;
        } else if (bill.kind === 'plan') {
          // An upgrade is granted now that it is paid (M3), unless the period it was priced for is over or it was cancelled.
          upgraded = await grantUpgrade(t, bill);
          upgradeLate = !upgraded;
        } else {
          await t.query('UPDATE pass_through_charges SET invoice_id = $3 WHERE tenant_id = $1 AND billing_charge_id = $2 AND invoice_id IS NULL', [business, bill.id, invoice.id]);
          if (bill.suspended_at && !bill.hold_released_at) {
            // It held the business suspended (R9-BILL 2): paid, it holds no more. Sends start again unless the plan or another bill still holds them.
            lifted = true;
            if ((await subOf(t))?.status !== 'suspended') released = await releaseSends(t);
            if (released) await tell(t, { kind: 'billing.resumed', key: `billing:bill-resumed:${bill.id}`, data: { billId: Number(bill.id) }, message: 'Your bill is paid. Bhava is sending again.' });
          }
        }
      }
      await writeAudit(t, { actor: 'billing', action: 'billing.bill_paid', target: `invoice:${invoice.id}`, details: { bill: Number(bill.id), kind: bill.kind, amountPaise: ev.payment.amountPaise ?? 0, invoice: invoice.number } });
      const expected = Number(bill.amount_paise);
      return {
        outcome: 'processed', bill, invoiceId: invoice.id, granted, endedUnpaid, paidTwice, upgraded, upgradeLate, lifted, released,
        mismatch: expected !== Number(ev.payment.amountPaise ?? 0) ? { expected, got: Number(ev.payment.amountPaise ?? 0) } : null,
      };
    });
    if (out.outcome !== 'processed') return out.outcome;
    if (out.endedUnpaid || out.paidTwice) {
      await opsAlert(platformDb, {
        tenantId: business, kind: out.paidTwice ? 'billing.bill_paid_twice' : 'billing.ended_item_paid', target: `invoice:${out.invoiceId}`, dedupeKey: `billing-bill-paid:${ev.payment.id}`,
        message: out.paidTwice
          ? `Bhava bill ${out.bill.id} was paid a second time (payment ${ev.payment.id}, invoice ${out.invoiceId}). Refund the second payment and issue a credit note.`
          : `A business paid for an add-on that had already ended unpaid (bill ${out.bill.id}, payment ${ev.payment.id}, invoice ${out.invoiceId}). Refund it and issue a credit note, or grant it by hand.`,
      });
    }
    if (out.upgradeLate) {
      await opsAlert(platformDb, {
        tenantId: business, kind: 'billing.upgrade_paid_late', target: `invoice:${out.invoiceId}`, dedupeKey: `billing-upgrade-late:${ev.payment.id}`,
        message: `A business paid for a plan upgrade after the period it was priced for had ended or the upgrade was withdrawn (bill ${out.bill.id}, payment ${ev.payment.id}, invoice ${out.invoiceId}). It was not granted: refund it and issue a credit note.`,
      });
    }
    if (out.upgraded) await syncPlan(business, { source: 'billing', reason: `upgrade paid (bill ${out.bill.id})` });
    if (out.lifted) await syncStatus(business);
    if (out.released) await switchesChanged();
    if (out.mismatch) {
      log.warn('billing.amount_mismatch', { tenantId: business, invoice: out.invoiceId, expected: out.mismatch.expected, got: out.mismatch.got });
      await opsAlert(platformDb, { tenantId: business, kind: 'billing.amount_mismatch', message: `A Bhava bill payment of ${out.mismatch.got} paise does not match the ${out.mismatch.expected} paise its invoice lists (invoice ${out.invoiceId}). Check it and issue a credit note if needed.`, target: `invoice:${out.invoiceId}`, dedupeKey: `billing-mismatch:${out.invoiceId}` });
    }
    if (out.granted?.kind === 'pack') await Promise.resolve(ctx.compliance?.releaseDmLimit?.()).catch((err) => reportError(err, { msg: 'billing.release_dm_limit' }));
    return 'processed';
  }

  /**
   * An add-on purchase still unpaid when its pay window ran out (M-1): its bill is ended at the provider, and the line ends
   * never granted. A bill the provider has paid in the meantime is left for its payment. -> true when it was ended
   */
  async function expireBill(id) {
    return locked(async (t) => {
      const [bill] = await t.query('SELECT * FROM billing_charges WHERE tenant_id = $1 AND id = $2 FOR UPDATE', [tenantId(), id]);
      if (!bill || bill.status !== 'open' || !bill.expires_at || new Date(bill.expires_at) > at()) return false;
      if (!(await closeBill(t, bill))) return false;
      if (bill.kind === 'item') {
        const ended = await t.query(
          `UPDATE subscription_items SET ends_at = GREATEST(starts_at, now()), provider_item_id = 'free:' || id WHERE tenant_id = $1 AND id = $2 AND granted_at IS NULL AND ends_at IS NULL RETURNING id`,
          [tenantId(), bill.item_id],
        );
        if (ended.length) await writeAudit(t, { actor: 'billing', action: 'billing.items_ended', target: `item:${bill.item_id}`, details: { items: [Number(bill.item_id)], reason: 'unpaid' } });
      }
      return true;
    });
  }

  /** A failed charge, or the provider giving up: grace until grace_until, with the owner told (F-53). */
  async function applyFailure({ ev, eventAtMs, lastMs, halted = false }) {
    const settings = await settingsOf(db);
    return locked(async (t) => {
      const s = await subOf(t, { forUpdate: true });
      if (!s) return 'unknown_subscription';
      if (ev.payment?.id) {
        if (await seenPayment(t, ev.payment.id)) return 'duplicate';
        await recordPayment(t, { s, payment: ev.payment, status: 'failed' });
      }
      if (stale(eventAtMs, lastMs) || s.status === 'cancelled') return 'stale';
      if (s.status === 'suspended') return 'processed';
      if (s.status === 'grace' || s.status === 'past_due') return 'processed'; // grace runs from the first failure, never longer
      // Referral free days not used yet run first: grace starts once they are used (R7-MONEY-3b).
      const failedAt = eventAtMs ?? +at();
      const from = Number(s.free_days) > 0 ? Math.max(failedAt, +paidUntil(s)) : failedAt;
      const until = new Date(from + Number(settings.grace_days) * DAY);
      const days = from > failedAt ? Math.ceil((+until - failedAt) / DAY) : Number(settings.grace_days);
      await t.query(`UPDATE subscriptions SET status = 'grace', grace_until = $2::timestamptz, updated_at = now() WHERE id = $1`, [s.id, iso(until)]);
      await tell(t, {
        kind: 'billing.payment_failed', key: `billing:failed:${s.id}:${+until}`, data: { days, subscriptionId: Number(s.id) },
        message: `Your Bhava payment didn’t go through. Update your payment method within ${days} days to keep sending.`,
      });
      await writeAudit(t, { actor: 'billing', action: 'billing.payment_failed', target: `subscription:${s.id}`, details: { graceUntil: iso(until), halted } });
      return 'processed';
    });
  }

  /** subscription.cancelled: the subscription ended. A business not held for money owed keeps its plan to the end of the paid period, then goes to Free (F-51). */
  async function applyCancel({ eventAtMs, lastMs }) {
    const outcome = await locked(async (t) => {
      const s = await subOf(t, { forUpdate: true });
      if (!s) return 'unknown_subscription';
      if (s.status === 'cancelled') return 'duplicate';
      if (stale(eventAtMs, lastMs)) return 'stale';
      if (s.status === 'suspended') {
        await t.query('UPDATE subscriptions SET cancelled_at = COALESCE(cancelled_at, now()), updated_at = now() WHERE id = $1', [s.id]);
        return 'processed';
      }
      // Ended before it was ever paid: the offer place it held goes back (M-8).
      const unpaidOffer = !s.current_period_end && s.offer_code ? s.offer_code : null;
      if (unpaidOffer) await t.query('SELECT release_offer_hold($1, false)', [unpaidOffer]);
      await t.query(`UPDATE subscriptions SET status = 'cancelled', cancelled_at = now(), next_plan = NULL, next_cycle = NULL, grace_until = NULL, offer_code = CASE WHEN $2 THEN NULL ELSE offer_code END, updated_at = now() WHERE id = $1`, [s.id, Boolean(unpaidOffer)]);
      await writeAudit(t, { actor: 'billing', action: 'billing.cancelled', target: `subscription:${s.id}` });
      return 'processed';
    });
    if (outcome === 'processed') {
      await endWithSubscription();
      await syncPlan(tenantId());
      // Its pass-through costs so far are billed now, not left for a renewal that will never come (M-2).
      await finalBill();
    }
    return outcome;
  }

  /** subscription.activated and .updated: the period, when newer than what is kept. */
  async function applyPeriod({ ev, eventAtMs, lastMs }) {
    if (!ev.subscription?.currentEnd) return 'not_handled';
    return locked(async (t) => {
      const s = await subOf(t, { forUpdate: true });
      if (!s) return 'unknown_subscription';
      if (stale(eventAtMs, lastMs)) return 'stale';
      const rows = await t.query(
        `UPDATE subscriptions SET current_period_start = $2::timestamptz, current_period_end = $3::timestamptz, updated_at = now()
         WHERE id = $1 AND current_period_end IS NOT NULL AND $3::timestamptz > current_period_end RETURNING id`,
        [s.id, iso(ev.subscription.currentStart * 1000), iso(ev.subscription.currentEnd * 1000)],
      );
      return rows.length ? 'processed' : 'not_handled';
    });
  }

  /**
   * Ends at the provider the subscription this business's row says Bhava already ended (provider_cancel_pending, M-6). A
   * cancel that fails is left owed, unless the provider shows that subscription ended anyway. -> true when nothing is owed
   */
  async function settleProviderCancel(q = db) {
    const [s] = await q.query('SELECT id, provider_cancel_pending FROM subscriptions WHERE tenant_id = $1', [tenantId()]);
    if (!s?.provider_cancel_pending) return true;
    try {
      await provider().cancel(s.provider_cancel_pending, { atCycleEnd: false });
    } catch (err) {
      const ended = await provider().fetch(s.provider_cancel_pending).then((sub) => ['cancelled', 'completed', 'expired'].includes(sub?.status), () => false);
      if (!ended) {
        reportError(err, { msg: 'billing.cancel_failed', tenantId: tenantId() });
        return false;
      }
    }
    await q.query('UPDATE subscriptions SET provider_cancel_pending = NULL, updated_at = now() WHERE id = $1 AND provider_cancel_pending = $2', [s.id, s.provider_cancel_pending]);
    return true;
  }

  // ---- the jobs ----

  /** Each business with a live subscription, as { tenantId, ... } rows (a platform read: it looks across businesses). */
  const liveSubscriptions = () => platformDb.query(`SELECT tenant_id, id, current_period_end FROM subscriptions WHERE status = ANY($1::text[]) AND provider_subscription_id IS NOT NULL ORDER BY tenant_id`, [LIVE]);

  /**
   * F-51 (user decision 2026-11-26): a cancelled subscription keeps its plan to the end of the period paid for; once that
   * period has ended the business falls back to Free here. Only a business still on the cancelled subscription's plan, and
   * not moved by Bhava's team since the cancellation, is moved: a console override stands. -> how many fell back
   */
  async function fallBackEnded(done) {
    const rows = await platformDb.query(
      `SELECT s.tenant_id FROM subscriptions s JOIN tenants t ON t.id = s.tenant_id
       WHERE s.status = 'cancelled' AND t.plan <> 'free' AND t.plan = s.plan
         AND (s.current_period_end IS NULL OR s.current_period_end + make_interval(days => s.free_days) <= $1::timestamptz)
         AND NOT EXISTS (SELECT 1 FROM plan_changes c WHERE c.tenant_id = s.tenant_id AND c.source = 'console' AND c.created_at > COALESCE(s.cancelled_at, s.updated_at))
       ORDER BY s.tenant_id`,
      [iso(at())],
    );
    let moved = 0;
    for (const { tenant_id: business } of rows) {
      try {
        if (await withTenant(business, () => syncPlan(business))) {
          moved += 1;
          // The plan ran to the end of its free days: they are used (R7-MONEY-3b).
          await platformDb.query(`UPDATE subscriptions SET free_days = 0, updated_at = now() WHERE tenant_id = $1 AND status = 'cancelled' AND free_days > 0`, [business]);
          // Moved to Free: its pass-through costs so far are billed now (M-2).
          await withTenant(business, () => finalBill());
        }
      } catch (err) {
        done.failed += 1;
        reportError(err, { msg: 'billing.fall_back_failed', tenantId: business });
      }
    }
    return moved;
  }

  /**
   * M-8: an offer place held for an owner who never paid is given back once its hold has run out. The unpaid subscription
   * that was priced with the offer is ended with it (at Razorpay too, owed until it is: provider_cancel_pending), so its
   * payment page can no longer be paid at the offer price; the owner can pick a plan again. A business that has paid keeps
   * its place (confirm_offer made it final). -> how many places were given back
   */
  async function releaseOfferHolds(done) {
    const rows = await platformDb.query('SELECT tenant_id, offer_code FROM offer_claims WHERE hold_until IS NOT NULL AND hold_until <= now() ORDER BY tenant_id');
    let released = 0;
    for (const { tenant_id: business, offer_code: code } of rows) {
      try {
        const ended = await withTenant(business, () => locked(async (t) => {
          const s = await subOf(t, { forUpdate: true });
          if (s?.current_period_end) return null;
          if (!(await t.query('SELECT release_offer_hold($1, true) AS ok', [code]))[0].ok) return null;
          released += 1;
          if (!s || s.offer_code !== code || s.status === 'cancelled') return null;
          await t.query(
            `UPDATE subscriptions SET status = 'cancelled', cancelled_at = now(), next_plan = NULL, next_cycle = NULL, grace_until = NULL, offer_code = NULL,
               provider_cancel_pending = provider_subscription_id, updated_at = now() WHERE id = $1`,
            [s.id],
          );
          await writeAudit(t, { actor: 'billing', action: 'billing.offer_hold_released', target: `subscription:${s.id}`, details: { offer: code } });
          return business;
        }));
        if (ended) await withTenant(ended, () => settleProviderCancel());
      } catch (err) {
        done.failed += 1;
        reportError(err, { msg: 'billing.offer_release_failed', tenantId: business });
      }
    }
    return released;
  }

  /**
   * Queues what the next charge must carry, for every live subscription: each add-on line granted before M-1 and not yet
   * queued (the retry of a line whose provider answer was lost: always with its first key), and each running monthly line once
   * its period is within a day of renewing. Ended add-ons lose their feature. Then the monthly pass-through bills, for every
   * business (passThroughBills, M-2). Safe to run any number of times.
   */
  async function renewals() {
    const settings = await settingsOf(platformDb);
    const done = { queued: 0, passThrough: 0, failed: 0, fellBack: 0 };
    done.fellBack = await fallBackEnded(done);
    done.offerHoldsReleased = await releaseOfferHolds(done);
    done.referralDays = await referralDays.grantAll(done);
    done.notOfferedEnded = await retireNotOffered(done);
    if (!complete(settings)) return done;
    // Cancelled subscriptions: lines still open, or a paid period that has since ended with its feature still on (money-10).
    const ending = await platformDb.query(
      `SELECT DISTINCT s.tenant_id FROM subscriptions s JOIN subscription_items i ON i.tenant_id = s.tenant_id JOIN addons a ON a.code = i.addon_code
       WHERE s.status = 'cancelled' AND ((i.ends_at IS NULL AND NOT (i.cycle = 'one_time' AND i.billed_through IS NOT NULL))
         OR (i.ends_at <= now() AND a.feature IS NOT NULL AND EXISTS (SELECT 1 FROM tenant_features f WHERE f.tenant_id = s.tenant_id AND f.feature = a.feature AND f.enabled)))
       ORDER BY s.tenant_id`,
    );
    for (const { tenant_id: business } of ending) {
      await withTenant(business, () => endWithSubscription()).catch((err) => {
        done.failed += 1;
        reportError(err, { msg: 'billing.end_lines_failed', tenantId: business });
      });
    }
    for (const sub of await liveSubscriptions()) {
      await withTenant(sub.tenant_id, async () => {
        try {
          await db.tx(async (t) => switchOffEnded(t));
          const s = await subOf(db);
          const months = monthsOf(s.cycle);
          for (const item of await pendingEnded(db)) await dropPending(item, s);
          // Lines granted before M-1 and not yet charged (bought before purchases were charged at once): their first charge still
          // rides on the next renewal. A purchase made since is charged on its own bill and granted only once paid.
          const fresh = await db.query(`SELECT * FROM subscription_items WHERE tenant_id = $1 AND provider_item_id IS NULL AND billed_through IS NULL AND ends_at IS NULL AND granted_at IS NOT NULL ORDER BY id`, [tenantId()]);
          for (const item of fresh) if (await queueItem(item, `item:${item.id}:first`, { settings, months })) done.queued += 1;
          const end = s.current_period_end ? new Date(s.current_period_end) : null;
          if (end && end - at() <= QUEUE_AHEAD_MS) {
            // Compared with the period end in the database, not with `end`: that came through the driver, which drops the
            // microseconds Postgres keeps, so a line billed through exactly the period end would look a little past it.
            const due = await db.query(
              `SELECT i.* FROM subscription_items i JOIN subscriptions s ON s.tenant_id = i.tenant_id
               WHERE i.tenant_id = $1 AND i.cycle = 'monthly' AND i.provider_item_id IS NULL AND i.billed_through IS NOT NULL AND i.billed_through <= s.current_period_end
                 AND (i.ends_at IS NULL OR i.ends_at > s.current_period_end) ORDER BY i.id`,
              [tenantId()],
            );
            for (const item of due) if (await queueItem(item, `item:${item.id}:${+end}`, { settings, months, since: new Date(+end - QUEUE_AHEAD_MS) })) done.queued += 1;
          }
        } catch (err) {
          done.failed += 1;
          reportError(err, { msg: 'billing.renewal_failed', tenantId: sub.tenant_id });
        }
      });
    }
    // Pass-through costs are billed on their own monthly bill, never on a renewal (M-2).
    done.passThrough = await passThroughBills(done);
    return done;
  }

  /**
   * The one writer of pass-through charges to the provider (F-114, 9.10; M-2, user decision 2026-11-30). WhatsApp, AI and
   * monthly-billed courier costs are billed on a bill of their own, never on a subscription charge, so a business on a
   * yearly plan, on Free, or whose subscription has ended is billed for them like any other:
   *   monthly  once a month, everything not yet billed from closed months (never this month, which is still counting)
   *   final    when a paid subscription ends (cancelled, moved to Free), everything not yet billed, this month so far too;
   *            what this month counts after it goes on the next monthly bill (usageChargesSql keeps the rest apart)
   * The rows are claimed for the bill (queued_at, billing_charge_id) in the same transaction that writes it, so a row is on
   * one bill only, and the usage job no longer changes it. The bill is then made at the provider (openBill); a failure there
   * leaves it open with no provider id, and the billing reconcile asks again with the same receipt. A total under the
   * provider's least (MIN_BILL_PAISE) waits for the next bill. One monthly bill per business and month (charge_key pt:<month>).
   * -> the bill's id, or null when nothing was billed
   */
  async function billPassThrough({ final = false } = {}) {
    const settings = await settingsOf(db);
    if (!complete(settings)) return null;
    const thisMonth = usageMonthOf(at());
    const passThrough = createPassThrough({ db });
    await passThrough.collect(previousMonth(thisMonth));
    if (final) await passThrough.collect(thisMonth);
    await db.query(usageChargesSql(final ? 'u.month <= $2::date' : 'u.month < $2::date'), [tenantId(), thisMonth]);
    const made = await locked(async (t) => {
      const rows = await t.query(
        `SELECT id, kind, period, amount_paise, quantity FROM pass_through_charges
         WHERE tenant_id = $1 AND collected_by = 'invoice' AND invoice_id IS NULL AND queued_at IS NULL AND kind = ANY($2::text[]) AND amount_paise > 0 AND (period < $3::date OR $4::boolean)
         ORDER BY id FOR UPDATE`,
        [tenantId(), Object.keys(INVOICED_PASS_THROUGH), thisMonth, final],
      );
      if (!rows.length) return null;
      const buyer = await buyerOf(t, settings);
      const placeOfSupply = buyer.stateCode || settings.state_code;
      const groups = new Map();
      for (const r of rows) {
        const key = `${day(r.period)}|${r.kind}`;
        const g = groups.get(key) ?? { kind: r.kind, month: day(r.period).slice(0, 7), amount: 0, quantity: 0 };
        g.amount += Number(r.amount_paise);
        g.quantity += Number(r.quantity);
        groups.set(key, g);
      }
      const lines = [...groups.keys()].sort().map((k) => groups.get(k)).map((g) => taxedLine({
        kind: 'pass_through', code: g.kind, description: `${INVOICED_PASS_THROUGH[g.kind].label} at cost, ${g.month}`, sac: settings.sac,
        quantity: g.quantity, unitPaise: 0, grossPaise: g.amount, rateBp: settings.tax_rate_bp, sellerState: settings.state_code, placeOfSupply,
      }));
      const total = totalsOf(lines).totalPaise;
      if (total < MIN_BILL_PAISE) return null;
      const key = final ? `pt-final:${rows[0].id}` : `pt:${thisMonth.slice(0, 7)}`;
      const [bill] = await t.query(
        `INSERT INTO billing_charges (tenant_id, kind, charge_key, amount_paise, lines, place_of_supply) VALUES ($1, 'pass_through', $2, $3, $4::jsonb, $5)
         ON CONFLICT (tenant_id, charge_key) DO NOTHING RETURNING *`,
        [tenantId(), key, total, JSON.stringify(lines), placeOfSupply],
      );
      // This month's bill is made already: what came in since waits for the next one.
      if (!bill) return null;
      await t.query('UPDATE pass_through_charges SET queued_at = now(), billing_charge_id = $3 WHERE tenant_id = $1 AND id = ANY($2::bigint[])', [tenantId(), rows.map((r) => Number(r.id)), bill.id]);
      await writeAudit(t, { actor: 'billing', action: 'billing.pass_through_billed', target: `bill:${bill.id}`, details: { final, totalPaise: total, rows: rows.length } });
      await tell(t, {
        kind: 'billing.bill_due', key: `billing:bill:${bill.id}`, data: { billId: Number(bill.id), totalPaise: total },
        message: `Your Bhava bill for WhatsApp, AI and courier costs (Rs ${(total / 100).toFixed(2)}) is ready. Pay it from the link Razorpay sent you.`,
      });
      return bill;
    });
    if (!made) return null;
    try {
      await openBill(made.id);
    } catch (err) {
      if (!(err instanceof ProviderError)) throw err;
      log.warn('billing.bill_open_deferred', { bill: Number(made.id), kind: err.kind, delivery: err.delivery });
    }
    return Number(made.id);
  }

  /**
   * The final pass-through bill of a business whose paid subscription has ended (M-2). Never stops what called it: costs it
   * could not bill now are still on the next monthly bill.
   */
  async function finalBill() {
    try {
      return await billPassThrough({ final: true });
    } catch (err) {
      reportError(err, { msg: 'billing.final_bill_failed', tenantId: tenantId() });
      return null;
    }
  }

  /**
   * The monthly pass-through bills (M-2): every business with costs not yet billed from a closed month, on any plan. A closed
   * month's WhatsApp or AI cost counts until bills have claimed all of it, whichever month it is: billPassThrough bills every
   * closed month (usageChargesSql, u.month < this month), so usage counted for a month before last (a late report, or no run
   * last month) is found here too, not only last month's.
   */
  async function passThroughBills(done) {
    const thisMonth = usageMonthOf(at());
    const rows = await platformDb.query(
      `SELECT DISTINCT x.tenant_id FROM (
         SELECT tenant_id FROM pass_through_charges WHERE collected_by = 'invoice' AND invoice_id IS NULL AND queued_at IS NULL AND period < $1::date AND amount_paise > 0
         UNION SELECT u.tenant_id FROM usage_months u
         WHERE u.month < $1::date AND u.meter IN ('whatsapp_messages', 'ai_units') AND u.cost_paise > (
           SELECT COALESCE(sum(p.amount_paise), 0) FROM pass_through_charges p
           WHERE p.tenant_id = u.tenant_id AND p.kind = CASE u.meter WHEN 'whatsapp_messages' THEN 'whatsapp' ELSE 'ai' END AND p.period = u.month
             AND p.collected_by = 'invoice' AND p.source_ref LIKE 'usage:%' AND (p.queued_at IS NOT NULL OR p.invoice_id IS NOT NULL)
         )
       ) x WHERE NOT EXISTS (SELECT 1 FROM billing_charges c WHERE c.tenant_id = x.tenant_id AND c.charge_key = $2)
       ORDER BY x.tenant_id`,
      [thisMonth, `pt:${thisMonth.slice(0, 7)}`],
    );
    let made = 0;
    for (const { tenant_id: business } of rows) {
      try {
        if (await withTenant(business, () => billPassThrough())) made += 1;
      } catch (err) {
        done.failed += 1;
        reportError(err, { msg: 'billing.pass_through_bill_failed', tenantId: business });
      }
    }
    return made;
  }

  /**
   * Grace (F-53): a reminder a day while it runs, then what billing_settings.after_grace says: 'suspend' is an owner-locked
   * pause of every send, with all data kept, lifted only by a payment or by Bhava's team; 'move_to_free' ends the
   * subscription and moves the business to Free.
   */
  async function graceSweep() {
    const settings = await settingsOf(platformDb);
    const nowAt = at();
    const done = { reminded: 0, suspended: 0, freed: 0 };
    const rows = await platformDb.query(`SELECT tenant_id, id, grace_until FROM subscriptions WHERE status IN ('grace', 'past_due') ORDER BY tenant_id`);
    for (const row of rows) {
      await withTenant(row.tenant_id, async () => {
        try {
          if (new Date(row.grace_until) > nowAt) {
            const daysLeft = Math.max(1, Math.ceil((new Date(row.grace_until) - nowAt) / DAY));
            const how = await db.tx((t) => remindGrace(t, {
              key: `billing:grace:${row.id}:${+new Date(row.grace_until)}:${daysLeft}`, daysLeft, data: { subscriptionId: Number(row.id) }, what: 'Your Bhava payment',
            }));
            if (how) done.reminded += 1;
            return;
          }
          await ensureCompliance();
          const moved = await locked(async (t) => {
            const [s] = await t.query(`SELECT * FROM subscriptions WHERE tenant_id = $1 AND status IN ('grace', 'past_due') AND grace_until <= $2::timestamptz FOR UPDATE`, [tenantId(), iso(nowAt)]);
            if (!s) return null;
            if (settings.after_grace === 'move_to_free') {
              // The period that went unpaid is not a paid period: it ends now, so the plan falls back at once (F-51).
              // Its referral free days ran before the grace did (applyFailure): they are used.
              await t.query(`UPDATE subscriptions SET status = 'cancelled', cancelled_at = now(), grace_until = NULL, next_plan = NULL, next_cycle = NULL, free_days = 0,
                current_period_end = LEAST(current_period_end, $2::timestamptz), provider_cancel_pending = provider_subscription_id, updated_at = now() WHERE id = $1`, [s.id, iso(nowAt)]);
              await writeAudit(t, { actor: 'billing', action: 'billing.moved_to_free', target: `subscription:${s.id}` });
              return { s, how: 'free' };
            }
            await t.query(`UPDATE subscriptions SET status = 'suspended', suspended_at = now(), free_days = 0, updated_at = now() WHERE id = $1`, [s.id]);
            await suspendSends(t, {
              key: `billing:suspended:${s.id}:${+new Date(s.grace_until)}`, data: { subscriptionId: Number(s.id) }, target: `subscription:${s.id}`,
              message: 'Sending is paused because your Bhava payment is overdue. Your data is safe. Pay to start again.',
            });
            return { s, how: 'suspend' };
          });
          if (!moved) return;
          if (moved.how === 'free') {
            done.freed += 1;
            await endWithSubscription();
            await syncPlan(tenantId());
            // Owed until Razorpay has it ended; the billing reconcile tries again (M-6).
            await settleProviderCancel();
            await finalBill();
          } else {
            done.suspended += 1;
            await syncStatus(tenantId());
            await switchesChanged();
          }
        } catch (err) {
          reportError(err, { msg: 'billing.grace_failed', tenantId: row.tenant_id });
        }
      });
    }
    await billsGrace(settings, nowAt, done);
    // A business whose status and subscription (or bills) disagree (a run stopped between the two writes) is brought into line.
    const holds = `EXISTS (SELECT 1 FROM billing_charges b WHERE b.tenant_id = t.id AND ${BILL_HOLDS})`;
    const drifted = await platformDb.query(
      `SELECT t.id FROM tenants t LEFT JOIN subscriptions s ON s.tenant_id = t.id
        WHERE ((s.status = 'suspended' OR ${holds}) AND t.status IN ('onboarding', 'active', 'paused'))
           OR (t.status = 'suspended' AND t.billing_suspended_from IS NOT NULL AND s.status IS DISTINCT FROM 'suspended' AND NOT ${holds})
        ORDER BY t.id`,
    );
    for (const { id } of drifted) {
      await withTenant(id, () => syncStatus(Number(id))).catch((err) => reportError(err, { msg: 'billing.status_sync_failed', tenantId: id }));
    }
    return done;
  }

  /**
   * An unpaid pass-through bill (R9-BILL decision 2, PROVISIONAL) takes the same path as an unpaid plan, with the same
   * settings: billing_settings.grace_days of grace from when it could first be paid (openBill sets grace_until; a bill made
   * before that column, still open, starts its grace now), a reminder a day, then the same owner-locked pause of sends and
   * tenants.status 'suspended' (syncStatus), lifted when it is paid (applyBill) or Bhava's team resumes billing. A bill is
   * money owed, so it is always suspension, whatever after_grace says ('move_to_free' would not settle it).
   */
  async function billsGrace(settings, nowAt, done) {
    await platformDb.query(
      `UPDATE billing_charges SET grace_until = $1::timestamptz WHERE kind = 'pass_through' AND status = 'open' AND provider_invoice_id IS NOT NULL AND grace_until IS NULL`,
      [iso(new Date(+nowAt + Number(settings.grace_days) * DAY))],
    );
    const bills = await platformDb.query(
      `SELECT tenant_id, id, grace_until FROM billing_charges b WHERE b.kind = 'pass_through' AND b.status = 'open' AND b.grace_until IS NOT NULL AND b.suspended_at IS NULL AND b.hold_released_at IS NULL
       ORDER BY b.tenant_id, b.id`,
    );
    for (const bill of bills) {
      await withTenant(bill.tenant_id, async () => {
        try {
          const what = 'Your Bhava bill for WhatsApp, AI and courier costs';
          if (new Date(bill.grace_until) > nowAt) {
            const daysLeft = Math.max(1, Math.ceil((new Date(bill.grace_until) - nowAt) / DAY));
            const how = await db.tx((t) => remindGrace(t, { key: `billing:bill-grace:${bill.id}:${+new Date(bill.grace_until)}:${daysLeft}`, daysLeft, data: { billId: Number(bill.id) }, what }));
            if (how) done.reminded += 1;
            return;
          }
          await ensureCompliance();
          const held = await locked(async (t) => {
            const [b] = await t.query(
              `SELECT id FROM billing_charges b WHERE b.tenant_id = $1 AND b.id = $2 AND b.kind = 'pass_through' AND b.status = 'open' AND b.suspended_at IS NULL AND b.hold_released_at IS NULL
                 AND b.grace_until <= $3::timestamptz FOR UPDATE`,
              [tenantId(), bill.id, iso(nowAt)],
            );
            if (!b) return false;
            await t.query('UPDATE billing_charges SET suspended_at = now() WHERE tenant_id = $1 AND id = $2', [tenantId(), b.id]);
            await suspendSends(t, {
              key: `billing:bill-suspended:${b.id}`, data: { billId: Number(b.id) }, target: `bill:${b.id}`,
              message: `Sending is paused because ${what.charAt(0).toLowerCase()}${what.slice(1)} is overdue. Your data is safe. Pay it to start again.`,
            });
            return true;
          });
          if (!held) return;
          done.suspended += 1;
          await syncStatus(tenantId());
          await switchesChanged();
        } catch (err) {
          reportError(err, { msg: 'billing.bill_grace_failed', tenantId: bill.tenant_id, bill: Number(bill.id) });
        }
      });
    }
  }

  // ---- the Platform Console (platform.js calls these inside withTenant) ----

  const platform = {
    async view() {
      const t = await tenantOf(db);
      const s = await subOf(db);
      const addons = await addonsByCode(db);
      const items = await runningItems(db);
      const overrides = await db.query('SELECT feature, enabled, limit_value FROM tenant_features WHERE tenant_id = $1 ORDER BY feature', [tenantId()]);
      const changes = await db.query('SELECT * FROM plan_changes WHERE tenant_id = $1 ORDER BY id DESC LIMIT 50', [tenantId()]);
      return {
        tenantId: Number(t.id), plan: t.plan, cycle: t.billing_cycle, status: s?.status ?? null, graceUntil: iso(s?.grace_until), periodEnd: iso(s?.current_period_end), offerCode: s?.offer_code ?? null,
        items: items.map((row) => toItem(row, addons)), billsDue: await billsDue(db),
        overrides: overrides.map((o) => ({ feature: o.feature, enabled: Boolean(o.enabled), limit: n(o.limit_value) })),
        changes: changes.map((c) => ({ fromPlan: c.from_plan, toPlan: c.to_plan, fromCycle: c.from_cycle, toCycle: c.to_cycle, actor: c.actor, source: c.source, reason: c.reason, at: iso(c.created_at) })),
      };
    },

    async overridePlan({ plan: target, cycle, reason }, actor) {
      const t = await tenantOf(db);
      await platformDb.query(
        `INSERT INTO plan_changes (tenant_id, from_plan, to_plan, from_cycle, to_cycle, actor, source, reason) VALUES ($1, $2, $3, $4, $5, $6, 'console', $7)`,
        [tenantId(), t.plan, target, t.billing_cycle, cycle ?? t.billing_cycle, actor, reason],
      );
      await db.tx(async (tx) => {
        await writeAudit(tx, { actor, action: 'billing.plan_override', target: 'plan', details: { from: t.plan, to: target, cycle: cycle ?? t.billing_cycle, reason } });
        await tell(tx, { kind: 'billing.plan_changed', key: `billing:override:${Date.now()}`, data: {}, message: 'Bhava’s team changed your plan. See Billing for the details.' });
      });
      return platform.view();
    },

    async suspend({ reason }, actor) {
      await ensureCompliance();
      await locked(async (t) => {
        const tenant = await tenantOf(t);
        const s = await subOf(t, { forUpdate: true });
        if (s) await t.query(`UPDATE subscriptions SET status = 'suspended', suspended_at = COALESCE(suspended_at, now()), updated_at = now() WHERE id = $1`, [s.id]);
        else await t.query(`INSERT INTO subscriptions (tenant_id, plan, cycle, status, suspended_at) VALUES ($1, $2, $3, 'suspended', now())`, [tenantId(), tenant.plan, tenant.billing_cycle]);
        await holdSends(t);
        await writeAudit(t, { actor, action: 'billing.suspended', target: 'billing', details: { reason } });
        await tell(t, { kind: 'billing.suspended', key: `billing:hold:${Date.now()}`, data: {}, message: 'Sending is paused for billing. Your data is safe. Contact Bhava to start again.' });
      });
      await syncStatus(tenantId());
      await switchesChanged();
      return platform.view();
    },

    async resume({ reason }, actor) {
      await ensureCompliance();
      await locked(async (t) => {
        const s = await subOf(t, { forUpdate: true });
        if (s && ['suspended', 'grace', 'past_due'].includes(s.status)) {
          await t.query(`UPDATE subscriptions SET status = CASE WHEN cancelled_at IS NOT NULL OR provider_subscription_id IS NULL AND current_period_end IS NULL THEN 'cancelled' ELSE 'active' END,
            grace_until = NULL, suspended_at = NULL, updated_at = now() WHERE id = $1`, [s.id]);
        }
        // An unpaid pass-through bill no longer suspends the business, as a plan's grace ends here (R9-BILL 2); it is still owed.
        await t.query(`UPDATE billing_charges SET hold_released_at = now() WHERE tenant_id = $1 AND kind = 'pass_through' AND status = 'open' AND hold_released_at IS NULL`, [tenantId()]);
        await releaseSends(t);
        await writeAudit(t, { actor, action: 'billing.resumed', target: 'billing', details: { reason } });
        await tell(t, { kind: 'billing.resumed', key: `billing:release:${Date.now()}`, data: {}, message: 'Bhava is sending again.' });
      });
      await syncStatus(tenantId());
      await switchesChanged();
      return platform.view();
    },

    /** A credit note against an issued invoice: the whole of what is left of it, or part; never more (F-55, 5.12). */
    async creditNote({ invoiceId, taxablePaise, reason }, actor) {
      const settings = await settingsOf(db);
      if (!complete(settings)) throw new ApiError('conflict', 'Set Bhava’s legal name, state and SAC first.', { reason: 'billing_not_ready' });
      const id = await locked(async (t) => {
        const [original] = await t.query(`SELECT * FROM bhava_invoices WHERE tenant_id = $1 AND id = $2 AND doc_type = 'invoice' FOR UPDATE`, [tenantId(), invoiceId]);
        if (!original) throw new ApiError('not_found', 'We couldn’t find that invoice for this business.');
        const lines = await t.query('SELECT * FROM bhava_invoice_lines WHERE tenant_id = $1 AND invoice_id = $2 ORDER BY position', [tenantId(), original.id]);
        const earlierDocs = await t.query(`SELECT id FROM bhava_invoices WHERE tenant_id = $1 AND original_invoice_id = $2`, [tenantId(), original.id]);
        const earlier = earlierDocs.length ? await t.query('SELECT * FROM bhava_invoice_lines WHERE tenant_id = $1 AND invoice_id = ANY($2::bigint[])', [tenantId(), earlierDocs.map((d) => Number(d.id))]) : [];
        const left = Number(original.taxable_paise) - earlier.reduce((total, l) => total + Number(l.taxable_paise), 0);
        const amount = taxablePaise ?? left;
        const intra = Number(original.cgst_paise) > 0 || (Number(original.igst_paise) === 0 && original.place_of_supply === original.seller?.stateCode);
        const credit = creditLines({ original: lines, earlier, amountPaise: amount, intra });
        if (!credit) throw new ApiError('validation_failed', left > 0 ? `A credit note can be for at most ${left} paise of this invoice.` : 'This invoice has been credited in full.', { fields: { taxablePaise: 'More than is left on the invoice' } });
        const doc = await issue(t, {
          docType: 'credit_note', sourceRef: `credit:${original.id}:${earlierDocs.length + 1}`, lines: credit, settings, buyer: original.buyer, placeOfSupply: original.place_of_supply,
          originalInvoiceId: original.id, reason,
        });
        await writeAudit(t, { actor, action: 'billing.credit_note', target: `invoice:${original.id}`, details: { creditNote: doc.number, taxablePaise: amount, reason } });
        return doc.id;
      });
      return invoices.get(id);
    },
  };

  return {
    plan, catalog, change, addItem, removeItem, invoices, issue, syncPlan, renewals, graceSweep, platform, settingsOf, complete, planByProviderId, lastApplied,
    applyCharge, applyFailure, applyCancel, applyPeriod, settleProviderCancel, referralDays, queueItem, applyBill, openBill, expireBill, billPassThrough, finalBill, passThroughBills, holdSends, releaseSends, financialYearOf, buyerOf, sellerOf, at,
    newRequestKey: () => crypto.randomUUID(),
  };
}
