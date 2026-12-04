/**
 * Razorpay: orders, payments and refunds with Basic auth (Bhava's own keys) or a Bearer token (a seller's own account, by
 * Partner OAuth); Route linked accounts and transfers; and the webhooks Razorpay sends. Amounts are integer paise.
 *
 * API (what src/adapters/razorpay calls):
 *   POST /v1/orders { amount, currency, receipt, notes, transfers? }     transfers: [{ account, amount }] is Route
 *   GET  /v1/orders/:id            GET /v1/orders/:id/payments
 *   GET  /v1/payments/:id
 *   POST /v1/payments/:id/refund { amount?, reverse_all? }               X-Refund-Idempotency repeats the same refund
 *   GET  /v1/payments/:id/refunds?count=&skip=                           a payment's refunds, newest first, with their notes
 *   GET  /v1/payments/:id/refunds/:refundId
 *   POST /v2/accounts              GET /v2/accounts/:id                  linked accounts (Route)
 *   GET  /v1/transfers/:id
 *   GET  /v1/payments/:id/transfers     POST /v1/payments/:id/transfers { transfers: [{ account, amount, currency, on_hold?, notes? }] }
 *       Route after capture: what of a captured payment goes to linked accounts (at most what is left of the payment)
 *   POST /v1/transfers/:id/reversals { amount, notes? }                  part of a transfer taken back to Bhava's account
 *   POST /token                                                          Partner OAuth: authorization_code or refresh_token
 *   POST /v1/customers   POST /v1/plans { period, interval, item: { name, amount } }                 Bhava's own billing (PRD 5.12)
 *   POST /v1/subscriptions { plan_id, customer_id, total_count, notes }      GET /v1/subscriptions/:id
 *   PATCH /v1/subscriptions/:id { plan_id, schedule_change_at: 'now' | 'cycle_end' }                 POST /v1/subscriptions/:id/cancel
 *   POST /v1/subscriptions/:id/addons { item: { name, amount }, quantity, notes }    DELETE /v1/addons/:id (only one not yet charged)
 *   GET  /v1/addons/:id   one add-on, with invoice_id: the subscription invoice that charged it (null until then)
 *   GET  /v1/invoices?subscription_id=&count=&skip=   a subscription's invoices, newest first: one per renewal, 'paid' with its
 *        payment_id, or 'issued' while the charge has failed (Razorpay retries it)
 *   POST /v1/invoices { type: 'invoice', customer_id, line_items: [{ name, amount, quantity }], receipt, expire_by?, notes }   a one-off bill
 *        outside any subscription; GET /v1/invoices/:id; POST /v1/invoices/:id/cancel (only one not yet paid). GET /v1/invoices
 *        also filters by receipt.
 *   GET  /v1/addons?count=&skip=&from=&to=   as Razorpay documents it: every add-on of the account, newest first, `count`
 *        (default 10, at most 100) from `skip`. It takes no subscription filter: a caller filters by subscription_id itself
 *   GET  /v1/settlements/recon/combined?year=&month=    with X-Razorpay-Account: what was settled to one linked account in a month
 *
 * Controls (under /__sim), beside the shared ones in base.mjs (faults, calls, the clock):
 *   POST /pay { orderId, method?, outcome?: 'captured' | 'failed' | 'authorized', webhook?, hold?, duplicates?, signature?, amount? }
 *       Plays the shopper paying. Returns { payment, signature } with the checkout signature the browser would bring back.
 *       With webhook true (the default when a webhook URL is set) it also sends payment.captured or payment.failed (and
 *       order.paid), signed with the webhook secret. `amount` pays a different amount than the order's, for the mismatch case.
 *       noFee true captures it with fee and tax null, as a payment whose fee Razorpay has not yet worked out; POST
 *       /payments/fee { paymentId } then fills them in. zeroFee true captures it with fee and tax reported as exactly 0.
 *   POST /capture { paymentId }                 an authorized payment is captured
 *   POST /quirks { refundIdempotency?, reversalInAnswer?, reverseAll? }   behaviour Razorpay has not documented, to test that
 *       Bhava does not depend on it: refundIdempotency false ignores X-Refund-Idempotency (every POST is a new refund);
 *       reversalInAnswer false leaves the Route reversal out of the refund's answer; reverseAll 'refund' (default) takes back
 *       the refund's amount from the transfer, 'whole' all that is left of it, 'prorata' the transfer's share of the refund.
 *       Cleared by reset.
 *   POST /accounts/kyc { id, status, reason? }  moves a linked account: created, under_review, needs_clarification, activated,
 *       rejected, suspended. `reason` is what Razorpay says is wrong (needs_clarification, rejected): the account then carries it
 *       in status_details, and POST /v2/accounts/:id/onboarding_links answers the hosted page where the owner puts it right
 *   POST /transfers/settle { id } | /transfers/fail { id }                sends transfer.processed / transfer.failed
 *   POST /oauth/code { accountId }              -> { code }: what the seller's consent screen would send back
 *   POST /webhooks/send { event, payload?, accountId?, ...delivery }     any event by hand, signed like the rest
 *   POST /billing/webhook-url { url }           where subscription events go: their own address, signed with billingWebhookSecret
 *   POST /subscriptions/authorize { id }        the payer finished the hosted page: active, subscription.activated
 *   POST /subscriptions/charge { id, outcome?: 'charged' | 'failed' | 'halted', ...delivery }
 *       A renewal on the controlled clock. charged: a captured payment for the plan's amount plus every add-on waiting, the
 *       period moves on one cycle from the clock's now, subscription.charged. failed: a failed payment, status pending,
 *       subscription.pending. halted: Razorpay gave up retrying, status halted, subscription.halted.
 *   POST /subscriptions/cancel { id }           subscription.cancelled
 *   POST /invoices/pay { id, outcome?: 'captured' | 'failed', ...delivery }   the customer pays a one-off bill on its hosted page:
 *       captured makes the invoice paid and sends invoice.paid (with the payment, its order and the invoice); failed only records
 *       a failed payment (the bill stays issued). A bill past its expire_by is expired and cannot be paid.
 *   POST /webhooks/url { url }    POST /webhooks/flush { order? }    POST /webhooks/redeliver { id, times? }    GET /webhooks
 *
 * Delivery options on every control that sends a webhook: duplicates (the same event id again), hold (keep it back, then
 * flush in another order: a "failed" after its "captured"), signature 'good' | 'bad' | 'none'. Each event has its own id
 * in X-Razorpay-Event-Id; a duplicate carries the same id. A partial fault (base.mjs) makes a call take effect and then
 * fail, which is how a refund or an order ends up existing when the caller saw an error.
 *
 * An event for a seller's own account is sent to that account's webhook URL (set with POST /webhooks/url { url, accountId }),
 * signed with that account's secret.
 */
import crypto from 'node:crypto';
import { SimError, createSim } from '../base.mjs';
import { createWebhooks, webhookControls } from '../webhooks.mjs';

const razorpayError = (status, description, code = 'BAD_REQUEST_ERROR') => new SimError(status, { error: { code, description, source: 'NA', step: 'NA', reason: 'NA', metadata: {} } });
const seconds = (ms) => Math.floor(ms / 1000);
const FEE_BP = 200; // 2% gateway fee
const FEE_TAX_BP = 1800; // 18% GST on the fee

export function createRazorpay({ keyId = 'rzp_test_sim', keySecret = 'sim-key-secret', webhookSecret = 'sim-webhook-secret', webhookUrl = null, billingWebhookSecret = 'sim-billing-webhook-secret', billingWebhookUrl = null, partner = { clientId: 'sim-partner-client', clientSecret: 'sim-partner-secret' } } = {}) {
  let customers;
  let plans;
  let subscriptions;
  let addons;
  let invoices;
  let billingUrl = billingWebhookUrl;
  let orders;
  let payments;
  let refunds;
  let refundKeys;
  let accounts;
  let transfers;
  let reversals;
  let tokens;
  let codes;
  let ownWebhooks;
  let seq;
  let quirks;
  const clear = () => {
    orders = new Map();
    payments = new Map();
    refunds = new Map();
    refundKeys = new Map();
    accounts = new Map();
    transfers = new Map();
    reversals = new Map();
    tokens = new Map();
    codes = new Map();
    ownWebhooks = new Map();
    customers = new Map();
    plans = new Map();
    subscriptions = new Map();
    addons = new Map();
    invoices = new Map();
    billingUrl = billingWebhookUrl;
    seq = 0;
    quirks = { refundIdempotency: true, reversalInAnswer: true, reverseAll: 'refund' };
  };
  clear();
  const nextId = (prefix) => `${prefix}_sim${String(++seq).padStart(10, '0')}`;

  /** Who is calling: Bhava's own keys ('platform'), or a seller's account by its OAuth token. */
  function caller(req) {
    const [kind, value] = String(req.headers.authorization ?? '').split(' ');
    if (kind?.toLowerCase() === 'basic' && value === Buffer.from(`${keyId}:${keySecret}`).toString('base64')) return 'platform';
    if (kind?.toLowerCase() === 'bearer' && tokens.has(value)) return tokens.get(value);
    throw razorpayError(401, 'The API key provided is invalid', 'BAD_REQUEST_ERROR');
  }
  const owned = (map, id, owner) => {
    const item = map.get(id);
    if (!item || item.owner !== owner) throw razorpayError(400, 'The id provided does not exist');
    return item;
  };
  const publicView = ({ owner: _owner, ...rest }) => rest;
  /** A refund as Razorpay answers it: with its Route reversal (Bhava's own account), unless that is left out. */
  const refundView = ({ owner: _owner, reversal, ...rest }, withReversal = true) => (withReversal && reversal
    ? { ...rest, reversal: { id: reversal.id, entity: 'reversal', transfer_id: reversal.transfer_id, amount: reversal.amount } }
    : rest);
  const feeOf = (amount) => {
    const fee = Math.round((amount * FEE_BP) / 10000);
    return { fee, tax: Math.round((fee * FEE_TAX_BP) / 10000) };
  };

  let sim = null;
  /** Signs with the platform's webhook secret, or with a seller's own when the event is for its own account. */
  const hooks = createWebhooks({
    clock: { now: () => sim.clock.now() },
    url: webhookUrl,
    sign: (raw, payload, { bad }) => ({
      'x-razorpay-signature': crypto.createHmac('sha256', `${payload?.__secret ?? webhookSecret}${bad ? '-wrong' : ''}`).update(raw).digest('hex'),
      'x-razorpay-event-id': payload?.__eventId ?? '',
    }),
  });

  sim = createSim({
    name: 'razorpay',
    errorBody: ({ kind, fault }) => ({ error: { code: fault.code ?? (kind === 'rate_limit' ? 'TOO_MANY_REQUESTS' : 'SERVER_ERROR'), description: `Simulated ${kind}.`, source: 'NA', step: 'NA', reason: 'NA', metadata: {} } }),
    reset: () => {
      clear();
      hooks.reset();
    },
    routes: (on) => {
      on('POST', '/v1/orders', (req) => {
        const owner = caller(req);
        const { amount, currency = 'INR', receipt, notes = {}, transfers: wanted } = req.body ?? {};
        if (!Number.isInteger(amount) || amount < 100) throw razorpayError(400, 'The amount must be an integer of at least 100 paise.');
        if (currency !== 'INR') throw razorpayError(400, 'Only INR is simulated.');
        if (wanted !== undefined) {
          if (owner !== 'platform') throw razorpayError(400, 'Route is not enabled for this account.');
          if (!Array.isArray(wanted) || !wanted.length) throw razorpayError(400, 'transfers must be a list.');
          let total = 0;
          for (const t of wanted) {
            const account = accounts.get(t?.account);
            if (!account) throw razorpayError(400, 'The linked account does not exist.');
            if (account.status !== 'activated') throw razorpayError(400, 'The linked account is not activated.');
            if (!Number.isInteger(t.amount) || t.amount < 100) throw razorpayError(400, 'A transfer amount must be an integer of at least 100 paise.');
            total += t.amount;
          }
          if (total > amount) throw razorpayError(400, 'The sum of transfers exceeds the order amount.');
        }
        const order = { id: nextId('order'), entity: 'order', amount, amount_paid: 0, amount_due: amount, currency, receipt, status: 'created', attempts: 0, notes, created_at: seconds(sim.clock.now()), owner, wanted: wanted ?? [] };
        orders.set(order.id, order);
        const { wanted: _wanted, ...view } = publicView(order);
        return view;
      });
      on('GET', '/v1/orders/:id', (req) => {
        const { wanted: _wanted, ...view } = publicView(owned(orders, req.params.id, caller(req)));
        return view;
      });
      on('GET', '/v1/orders/:id/payments', (req) => {
        const order = owned(orders, req.params.id, caller(req));
        const items = [...payments.values()].filter((p) => p.order_id === order.id).map(publicView);
        return { entity: 'collection', count: items.length, items };
      });
      on('GET', '/v1/payments/:id', (req) => publicView(owned(payments, req.params.id, caller(req))));
      on('POST', '/v1/payments/:id/refund', (req) => {
        const owner = caller(req);
        const payment = owned(payments, req.params.id, owner);
        const key = quirks.refundIdempotency ? req.headers['x-refund-idempotency'] : null;
        if (key && refundKeys.has(`${payment.id}:${key}`)) return publicView(refunds.get(refundKeys.get(`${payment.id}:${key}`)));
        if (payment.status !== 'captured') throw razorpayError(400, 'Only a captured payment can be refunded.');
        const amount = req.body?.amount ?? payment.amount - payment.amount_refunded;
        if (!Number.isInteger(amount) || amount < 1) throw razorpayError(400, 'The refund amount must be a positive integer.');
        if (amount > payment.amount - payment.amount_refunded) throw razorpayError(400, 'The total refund amount is greater than the refund payment amount');
        payment.amount_refunded += amount;
        payment.refund_status = payment.amount_refunded === payment.amount ? 'full' : 'partial';
        const notes = req.body?.notes && typeof req.body.notes === 'object' ? { ...req.body.notes } : {};
        const refund = { id: nextId('rfnd'), entity: 'refund', amount, currency: payment.currency, payment_id: payment.id, notes, status: 'processed', created_at: seconds(sim.clock.now()), owner };
        // Route: take the same amount back from the transfer, when asked to (or, by quirk, all that is left, or its share).
        const transfer = [...transfers.values()].find((t) => t.source === payment.id);
        if (transfer && req.body?.reverse_all) {
          const left = transfer.amount - transfer.amount_reversed;
          const wanted = quirks.reverseAll === 'whole' ? left : quirks.reverseAll === 'prorata' ? Math.floor((amount * transfer.amount) / payment.amount) : amount;
          const reverse = Math.min(wanted, left);
          if (reverse > 0) {
            transfer.amount_reversed += reverse;
            const reversal = { id: nextId('rvrsl'), entity: 'reversal', transfer_id: transfer.id, amount: reverse, currency: 'INR', notes: {}, created_at: seconds(sim.clock.now()) };
            refund.reversal = reversal;
          }
        }
        refunds.set(refund.id, refund);
        if (key) refundKeys.set(`${payment.id}:${key}`, refund.id);
        return refundView(refund, quirks.reversalInAnswer);
      });
      on('GET', '/v1/payments/:id/refunds', (req) => {
        const payment = owned(payments, req.params.id, caller(req));
        const count = Math.min(100, Math.max(1, Number(req.query.count) || 10));
        const skip = Math.max(0, Number(req.query.skip) || 0);
        const all = [...refunds.values()].filter((r) => r.payment_id === payment.id).reverse();
        const items = all.slice(skip, skip + count).map((r) => refundView(r, false));
        return { entity: 'collection', count: items.length, items };
      });
      on('GET', '/v1/payments/:id/refunds/:refundId', (req) => {
        const payment = owned(payments, req.params.id, caller(req));
        const refund = refunds.get(req.params.refundId);
        if (!refund || refund.payment_id !== payment.id) throw razorpayError(400, 'The id provided does not exist');
        return refundView(refund, quirks.reversalInAnswer);
      });
      on('POST', '/v2/accounts', (req) => {
        if (caller(req) !== 'platform') throw razorpayError(400, 'Route is not enabled for this account.');
        const { email, phone, legal_business_name: name, reference_id: reference } = req.body ?? {};
        if (!email || !name) throw razorpayError(400, 'email and legal_business_name are required.');
        const existing = [...accounts.values()].find((a) => reference && a.reference_id === reference);
        if (existing) return existing;
        const account = { id: nextId('acc'), entity: 'account', type: 'route', status: 'created', email, phone: phone ?? '', legal_business_name: name, reference_id: reference ?? '', created_at: seconds(sim.clock.now()) };
        accounts.set(account.id, account);
        return account;
      });
      on('POST', '/v2/accounts/:id/onboarding_links', (req) => {
        if (caller(req) !== 'platform') throw razorpayError(400, 'Route is not enabled for this account.');
        const account = accounts.get(req.params.id);
        if (!account) throw razorpayError(400, 'The id provided does not exist');
        if (account.status === 'activated') throw razorpayError(400, 'The account is already activated.');
        return { entity: 'onboarding_link', account_id: account.id, short_url: `https://rzp.sim.test/kyc/${account.id}` };
      });
      on('GET', '/v2/accounts/:id', (req) => {
        if (caller(req) !== 'platform') throw razorpayError(400, 'Route is not enabled for this account.');
        const account = accounts.get(req.params.id);
        if (!account) throw razorpayError(400, 'The id provided does not exist');
        return account;
      });
      on('GET', '/v1/payments/:id/transfers', (req) => {
        if (caller(req) !== 'platform') throw razorpayError(400, 'Route is not enabled for this account.');
        const payment = owned(payments, req.params.id, 'platform');
        const items = [...transfers.values()].filter((t) => t.source === payment.id);
        return { entity: 'collection', count: items.length, items };
      });
      on('POST', '/v1/payments/:id/transfers', (req) => {
        if (caller(req) !== 'platform') throw razorpayError(400, 'Route is not enabled for this account.');
        const payment = owned(payments, req.params.id, 'platform');
        if (payment.status !== 'captured') throw razorpayError(400, 'Only a captured payment can be transferred.');
        const wanted = req.body?.transfers;
        if (!Array.isArray(wanted) || !wanted.length) throw razorpayError(400, 'transfers must be a list.');
        const already = [...transfers.values()].filter((t) => t.source === payment.id).reduce((sum, t) => sum + t.amount, 0);
        let total = 0;
        for (const t of wanted) {
          const account = accounts.get(t?.account);
          if (!account) throw razorpayError(400, 'The linked account does not exist.');
          if (account.status !== 'activated') throw razorpayError(400, 'The linked account is not activated.');
          if (!Number.isInteger(t.amount) || t.amount < 100) throw razorpayError(400, 'A transfer amount must be an integer of at least 100 paise.');
          total += t.amount;
        }
        if (already + total > payment.amount) throw razorpayError(400, 'The sum of transfers exceeds the payment amount.');
        const items = wanted.map((t) => {
          const transfer = { id: nextId('trf'), entity: 'transfer', source: payment.id, recipient: t.account, amount: t.amount, amount_reversed: 0, currency: 'INR', on_hold: Boolean(t.on_hold), notes: t.notes ?? {}, status: 'created', created_at: seconds(sim.clock.now()) };
          transfers.set(transfer.id, transfer);
          return transfer;
        });
        return { entity: 'collection', count: items.length, items };
      });
      on('POST', '/v1/transfers/:id/reversals', (req) => {
        if (caller(req) !== 'platform') throw razorpayError(400, 'Route is not enabled for this account.');
        const transfer = transfers.get(req.params.id);
        if (!transfer) throw razorpayError(400, 'The id provided does not exist');
        const amount = req.body?.amount ?? transfer.amount - transfer.amount_reversed;
        if (!Number.isInteger(amount) || amount < 1) throw razorpayError(400, 'The reversal amount must be a positive integer.');
        if (amount > transfer.amount - transfer.amount_reversed) throw razorpayError(400, 'The reversal amount is greater than the amount left on the transfer.');
        transfer.amount_reversed += amount;
        const reversal = { id: nextId('rvrsl'), entity: 'reversal', transfer_id: transfer.id, amount, currency: 'INR', notes: req.body?.notes ?? {}, created_at: seconds(sim.clock.now()) };
        reversals.set(reversal.id, reversal);
        return reversal;
      });
      on('GET', '/v1/transfers/:id', (req) => {
        if (caller(req) !== 'platform') throw razorpayError(400, 'Route is not enabled for this account.');
        const transfer = transfers.get(req.params.id);
        if (!transfer) throw razorpayError(400, 'The id provided does not exist');
        return transfer;
      });
      // ---- Subscriptions: what a business pays Bhava. Bhava's own keys only.
      const billingOnly = (req) => {
        if (caller(req) !== 'platform') throw razorpayError(400, 'Subscriptions are not enabled for this account.');
      };
      const subscriptionOf = (id) => {
        const subscription = subscriptions.get(id);
        if (!subscription) throw razorpayError(400, 'The id provided does not exist');
        return subscription;
      };
      on('POST', '/v1/customers', (req) => {
        billingOnly(req);
        const { name = '', email = '', contact = '', notes = {} } = req.body ?? {};
        const existing = [...customers.values()].find((c) => c.email === email && c.contact === contact && (email || contact));
        if (existing) return existing;
        const customer = { id: nextId('cust'), entity: 'customer', name, email, contact, notes, created_at: seconds(sim.clock.now()) };
        customers.set(customer.id, customer);
        return customer;
      });
      on('POST', '/v1/plans', (req) => {
        billingOnly(req);
        const { period, interval = 1, item, notes = {} } = req.body ?? {};
        if (!['monthly', 'yearly'].includes(period)) throw razorpayError(400, 'period is monthly or yearly.');
        if (!Number.isInteger(item?.amount) || item.amount < 100) throw razorpayError(400, 'The amount must be an integer of at least 100 paise.');
        const plan = { id: nextId('plan'), entity: 'plan', period, interval, item: { name: item.name ?? '', amount: item.amount, currency: 'INR' }, notes, created_at: seconds(sim.clock.now()) };
        plans.set(plan.id, plan);
        return plan;
      });
      on('POST', '/v1/subscriptions', (req) => {
        billingOnly(req);
        const { plan_id: planId, customer_id: customerId, total_count: totalCount = 120, quantity = 1, start_at: startAt = null, notes = {} } = req.body ?? {};
        if (!plans.has(planId)) throw razorpayError(400, 'The plan does not exist.');
        if (customerId && !customers.has(customerId)) throw razorpayError(400, 'The customer does not exist.');
        const id = nextId('sub');
        const subscription = { id, entity: 'subscription', plan_id: planId, customer_id: customerId ?? null, status: 'created', quantity, total_count: totalCount, paid_count: 0, current_start: null, current_end: null, start_at: startAt, ended_at: null, has_scheduled_changes: false, scheduled_plan_id: null, short_url: `https://rzp.io/i/${id}`, notes, created_at: seconds(sim.clock.now()) };
        subscriptions.set(id, subscription);
        return subscriptionView(subscription);
      });
      on('GET', '/v1/invoices', (req) => {
        billingOnly(req);
        if (req.query?.receipt) {
          const items = [...invoices.values()].filter((i) => i.receipt === req.query.receipt).map(billView);
          return { entity: 'collection', count: items.length, items };
        }
        const count = Math.min(100, Math.max(1, Number(req.query?.count ?? 10) || 10));
        const skip = Math.max(0, Number(req.query?.skip ?? 0) || 0);
        const all = [...invoices.values()].filter((i) => !req.query?.subscription_id || i.subscription_id === req.query.subscription_id).sort((x, y) => y.created_at - x.created_at || (x.id < y.id ? 1 : -1));
        const items = all.slice(skip, skip + count);
        return { entity: 'collection', count: items.length, items };
      });
      on('POST', '/v1/invoices', (req) => {
        billingOnly(req);
        const { type = 'invoice', customer_id: customerId, line_items: lineItems, receipt = null, description = '', expire_by: expireBy = null, notes = {} } = req.body ?? {};
        if (type !== 'invoice') throw razorpayError(400, 'Only type invoice is simulated.');
        if (!customers.has(customerId)) throw razorpayError(400, 'The customer does not exist.');
        if (!Array.isArray(lineItems) || !lineItems.length) throw razorpayError(400, 'line_items must be a list.');
        if (lineItems.some((l) => !Number.isInteger(l?.amount) || l.amount < 1)) throw razorpayError(400, 'A line amount must be whole paise.');
        if (receipt && [...invoices.values()].some((i) => i.receipt === receipt)) throw razorpayError(400, 'An invoice with this receipt already exists.');
        const amount = lineItems.reduce((sum, l) => sum + l.amount * (l.quantity ?? 1), 0);
        if (amount < 100) throw razorpayError(400, 'The amount must be at least 100 paise.');
        const id = nextId('inv');
        const bill = {
          id, entity: 'invoice', type: 'invoice', subscription_id: null, customer_id: customerId, receipt, description, line_items: lineItems.map((l) => ({ name: l.name ?? '', amount: l.amount, quantity: l.quantity ?? 1, currency: 'INR' })),
          amount, amount_paid: 0, amount_due: amount, currency: 'INR', status: 'issued', order_id: nextId('order'), payment_id: null, short_url: `https://rzp.io/i/${id}`, expire_by: expireBy, notes,
          paid_at: null, cancelled_at: null, created_at: seconds(sim.clock.now()),
        };
        invoices.set(id, bill);
        return billView(bill);
      });
      on('GET', '/v1/invoices/:id', (req) => {
        billingOnly(req);
        const bill = invoices.get(req.params.id);
        if (!bill) throw razorpayError(400, 'The id provided does not exist');
        return billView(bill);
      });
      on('POST', '/v1/invoices/:id/cancel', (req) => {
        billingOnly(req);
        const bill = invoices.get(req.params.id);
        if (!bill || bill.subscription_id) throw razorpayError(400, 'The id provided does not exist');
        if (bill.status === 'paid') throw razorpayError(400, 'Invoice is not cancellable in paid status');
        if (bill.status !== 'cancelled') Object.assign(bill, { status: 'cancelled', cancelled_at: seconds(sim.clock.now()) });
        return billView(bill);
      });
      on('GET', '/v1/subscriptions/:id', (req) => {
        billingOnly(req);
        return subscriptionView(subscriptionOf(req.params.id));
      });
      on('PATCH', '/v1/subscriptions/:id', (req) => {
        billingOnly(req);
        const subscription = subscriptionOf(req.params.id);
        const { plan_id: planId, schedule_change_at: at = 'now' } = req.body ?? {};
        if (!plans.has(planId)) throw razorpayError(400, 'The plan does not exist.');
        if (['cancelled', 'completed', 'expired'].includes(subscription.status)) throw razorpayError(400, 'The subscription has ended.');
        if (at === 'cycle_end') Object.assign(subscription, { has_scheduled_changes: true, scheduled_plan_id: planId });
        else Object.assign(subscription, { plan_id: planId, has_scheduled_changes: false, scheduled_plan_id: null });
        return subscriptionView(subscription);
      });
      on('POST', '/v1/subscriptions/:id/cancel', (req) => {
        billingOnly(req);
        const subscription = subscriptionOf(req.params.id);
        if (req.body?.cancel_at_cycle_end) subscription.cancel_at_cycle_end = true;
        else Object.assign(subscription, { status: 'cancelled', ended_at: seconds(sim.clock.now()) });
        return subscriptionView(subscription);
      });
      on('POST', '/v1/subscriptions/:id/addons', (req) => {
        billingOnly(req);
        const subscription = subscriptionOf(req.params.id);
        const { item, quantity = 1, notes = {} } = req.body ?? {};
        if (!Number.isInteger(item?.amount) || item.amount < 0) throw razorpayError(400, 'The amount must be whole paise.');
        const addon = { id: nextId('ao'), entity: 'addon', subscription_id: subscription.id, item: { name: item.name ?? '', amount: item.amount, currency: 'INR' }, quantity, notes, invoice_id: null, created_at: seconds(sim.clock.now()) };
        addons.set(addon.id, addon);
        return addon;
      });
      on('GET', '/v1/addons', (req) => {
        billingOnly(req);
        const count = Math.min(100, Math.max(1, Number(req.query?.count ?? 10) || 10));
        const skip = Math.max(0, Number(req.query?.skip ?? 0) || 0);
        const from = Number(req.query?.from ?? 0) || 0;
        const to = Number(req.query?.to ?? 0) || Infinity;
        const all = [...addons.values()].filter((a) => a.created_at >= from && a.created_at <= to).sort((x, y) => y.created_at - x.created_at || (x.id < y.id ? 1 : -1));
        const items = all.slice(skip, skip + count);
        return { entity: 'collection', count: items.length, items };
      });
      on('GET', '/v1/addons/:id', (req) => {
        billingOnly(req);
        const addon = addons.get(req.params.id);
        if (!addon) throw razorpayError(400, 'The id provided does not exist');
        return { ...addon };
      });
      on('DELETE', '/v1/addons/:id', (req) => {
        billingOnly(req);
        const addon = addons.get(req.params.id);
        if (!addon) throw razorpayError(400, 'The id provided does not exist');
        if (addon.invoice_id) throw razorpayError(400, 'The addon has already been charged and cannot be deleted.');
        addons.delete(addon.id);
        return [];
      });
      on('GET', '/v1/settlements/recon/combined', (req) => {
        if (caller(req) !== 'platform') throw razorpayError(400, 'Route is not enabled for this account.');
        const account = req.headers['x-razorpay-account'];
        if (!accounts.has(account)) throw razorpayError(400, 'The linked account does not exist.');
        const year = Number(req.query?.year);
        const month = Number(req.query?.month);
        const inMonth = (at) => {
          const d = new Date(at * 1000 + 330 * 60_000);
          return d.getUTCFullYear() === year && d.getUTCMonth() + 1 === month;
        };
        const items = [];
        for (const transfer of transfers.values()) {
          if (transfer.recipient !== account) continue;
          const payment = payments.get(transfer.source);
          const settled = transfer.status === 'processed';
          if (inMonth(transfer.created_at)) items.push({ entity_id: transfer.id, type: 'transfer', amount: transfer.amount, fee: payment?.fee ?? 0, tax: payment?.tax ?? 0, payment_id: transfer.source, transfer_id: transfer.id, settled, settlement_id: settled ? `setl_${transfer.id.slice(4)}` : null, created_at: transfer.created_at });
          for (const refund of refunds.values()) {
            if (refund.reversal?.transfer_id === transfer.id && inMonth(refund.created_at)) items.push({ entity_id: refund.reversal.id, type: 'reversal', amount: refund.reversal.amount, fee: 0, tax: 0, payment_id: refund.payment_id, transfer_id: transfer.id, settled: true, settlement_id: null, created_at: refund.created_at });
          }
          for (const reversal of reversals.values()) {
            if (reversal.transfer_id === transfer.id && inMonth(reversal.created_at)) items.push({ entity_id: reversal.id, type: 'reversal', amount: reversal.amount, fee: 0, tax: 0, payment_id: transfer.source, transfer_id: transfer.id, settled: true, settlement_id: null, created_at: reversal.created_at });
          }
        }
        return { entity: 'collection', count: items.length, items };
      });
      on('POST', '/token', (req) => {
        const body = req.body ?? {};
        if (body.client_id !== partner.clientId || body.client_secret !== partner.clientSecret) throw razorpayError(401, 'The client is not recognised.');
        let accountId;
        if (body.grant_type === 'authorization_code') {
          accountId = codes.get(body.code);
          if (!accountId) throw razorpayError(400, 'The code is invalid or was already used.');
          codes.delete(body.code);
        } else if (body.grant_type === 'refresh_token') {
          accountId = [...tokens.entries()].find(([token]) => token === `refresh:${body.refresh_token}`)?.[1];
          if (!accountId) throw razorpayError(400, 'The refresh token is invalid.');
        } else throw razorpayError(400, 'Unsupported grant_type.');
        const access = `rzp_at_${crypto.randomBytes(12).toString('hex')}`;
        const refresh = `rzp_rt_${crypto.randomBytes(12).toString('hex')}`;
        tokens.set(access, accountId);
        tokens.set(`refresh:${refresh}`, accountId);
        return { access_token: access, refresh_token: refresh, token_type: 'Bearer', expires_in: 7776000, razorpay_account_id: accountId, public_token: `rzp_test_oauth_${accountId}` };
      });
    },
    controls: (on) => {
      // Registered before the shared webhook controls, so a seller's own account can have its own address and secret.
      on('POST', '/webhooks/url', ({ body }) => {
        if (body.accountId) {
          ownWebhooks.set(body.accountId, { url: body.url, secret: body.secret ?? `sim-own-webhook-${body.accountId}` });
          return { url: body.url, accountId: body.accountId, secret: ownWebhooks.get(body.accountId).secret };
        }
        hooks.setUrl(body.url);
        return { url: hooks.url };
      });
      webhookControls(on, hooks);
      on('POST', '/webhooks/send', ({ body }) => sendEvent(body.event, body.payload ?? {}, body.accountId ?? 'platform', body));
      on('POST', '/billing/webhook-url', ({ body }) => {
        billingUrl = body.url || null;
        return { url: billingUrl, secret: billingWebhookSecret };
      });
      const controlled = (id) => {
        const subscription = subscriptions.get(id);
        if (!subscription) throw new SimError(404, { error: 'No such subscription.' });
        return subscription;
      };
      const subscriptionEvent = (event, subscription, payment, options) => sendEvent(event, { subscription: { entity: subscriptionView(subscription) }, ...(payment ? { payment: { entity: payment } } : {}) }, 'billing', options);
      on('POST', '/subscriptions/authorize', async ({ body }) => {
        const subscription = controlled(body.id);
        if (subscription.status === 'created') subscription.status = 'authenticated';
        return { subscription: subscriptionView(subscription), webhook: await subscriptionEvent('subscription.authenticated', subscription, null, body) };
      });
      on('POST', '/subscriptions/charge', async ({ body }) => {
        const subscription = controlled(body.id);
        if (['cancelled', 'completed', 'expired'].includes(subscription.status)) throw new SimError(409, { error: 'That subscription has ended.' });
        const outcome = body.outcome ?? 'charged';
        if (!['charged', 'failed', 'halted'].includes(outcome)) throw new SimError(400, { error: 'outcome is charged, failed or halted.' });
        const now = seconds(sim.clock.now());
        if (outcome === 'halted') {
          subscription.status = 'halted';
          return { subscription: subscriptionView(subscription), webhooks: [await subscriptionEvent('subscription.halted', subscription, null, body)] };
        }
        if (outcome === 'charged' && subscription.has_scheduled_changes) Object.assign(subscription, { plan_id: subscription.scheduled_plan_id, has_scheduled_changes: false, scheduled_plan_id: null });
        const plan = plans.get(subscription.plan_id);
        const waiting = [...addons.values()].filter((a) => a.subscription_id === subscription.id && !a.invoice_id);
        const amount = plan.item.amount * subscription.quantity + waiting.reduce((sum, a) => sum + a.item.amount * a.quantity, 0);
        const invoiceId = nextId('inv');
        const payment = {
          id: nextId('pay'), entity: 'payment', amount, currency: 'INR', status: outcome === 'charged' ? 'captured' : 'failed', order_id: null, invoice_id: invoiceId, method: body.method ?? 'card',
          captured: outcome === 'charged', error_code: outcome === 'failed' ? 'BAD_REQUEST_ERROR' : null, error_description: outcome === 'failed' ? 'Payment failed' : null, created_at: now,
        };
        payments.set(payment.id, { ...payment, amount_refunded: 0, refund_status: null, fee: 0, tax: 0, owner: 'platform' });
        const end = new Date(now * 1000);
        if (plan.period === 'yearly') end.setUTCFullYear(end.getUTCFullYear() + plan.interval);
        else end.setUTCMonth(end.getUTCMonth() + plan.interval);
        invoices.set(invoiceId, {
          id: invoiceId, entity: 'invoice', type: 'invoice', subscription_id: subscription.id, customer_id: subscription.customer_id, payment_id: payment.id, amount, amount_paid: outcome === 'charged' ? amount : 0,
          currency: 'INR', status: outcome === 'charged' ? 'paid' : 'issued', billing_start: now, billing_end: seconds(+end), paid_at: outcome === 'charged' ? now : null, created_at: now,
        });
        if (outcome === 'failed') {
          subscription.status = 'pending';
          return { subscription: subscriptionView(subscription), payment, webhooks: [await subscriptionEvent('subscription.pending', subscription, payment, body)] };
        }
        for (const addon of waiting) addon.invoice_id = invoiceId;
        Object.assign(subscription, { status: 'active', paid_count: subscription.paid_count + 1, current_start: now, current_end: seconds(+end) });
        const webhooks = [];
        if (subscription.paid_count === 1) webhooks.push(await subscriptionEvent('subscription.activated', subscription, null, body));
        webhooks.push(await subscriptionEvent('subscription.charged', subscription, payment, body));
        if (subscription.cancel_at_cycle_end) Object.assign(subscription, { status: 'cancelled', ended_at: subscription.current_end });
        return { subscription: subscriptionView(subscription), payment, addons: waiting, webhooks };
      });
      on('POST', '/subscriptions/cancel', async ({ body }) => {
        const subscription = controlled(body.id);
        Object.assign(subscription, { status: 'cancelled', ended_at: seconds(sim.clock.now()) });
        return { subscription: subscriptionView(subscription), webhook: await subscriptionEvent('subscription.cancelled', subscription, null, body) };
      });
      on('POST', '/invoices/pay', async ({ body }) => {
        const bill = invoices.get(body.id);
        if (!bill || bill.subscription_id) throw new SimError(404, { error: 'No such one-off invoice.' });
        const view = billView(bill);
        if (view.status !== 'issued') throw new SimError(409, { error: `That invoice is ${view.status}.` });
        const outcome = body.outcome ?? 'captured';
        if (!['captured', 'failed'].includes(outcome)) throw new SimError(400, { error: 'outcome is captured or failed.' });
        const now = seconds(sim.clock.now());
        const payment = {
          id: nextId('pay'), entity: 'payment', amount: bill.amount, currency: 'INR', status: outcome, order_id: bill.order_id, invoice_id: bill.id, method: body.method ?? 'upi',
          captured: outcome === 'captured', error_code: outcome === 'failed' ? 'BAD_REQUEST_ERROR' : null, error_description: outcome === 'failed' ? 'Payment failed' : null, created_at: now,
        };
        payments.set(payment.id, { ...payment, amount_refunded: 0, refund_status: null, fee: 0, tax: 0, owner: 'platform' });
        if (outcome === 'failed') return { invoice: billView(bill), payment, webhooks: [] };
        Object.assign(bill, { status: 'paid', payment_id: payment.id, amount_paid: bill.amount, amount_due: 0, paid_at: now });
        const order = { id: bill.order_id, entity: 'order', amount: bill.amount, amount_paid: bill.amount, amount_due: 0, currency: 'INR', receipt: bill.receipt, status: 'paid', created_at: bill.created_at };
        const webhook = await sendEvent('invoice.paid', { payment: { entity: payment }, order: { entity: order }, invoice: { entity: billView(bill) } }, 'billing', body);
        return { invoice: billView(bill), payment, webhooks: [webhook] };
      });
      on('POST', '/pay', async ({ body }) => {
        const order = orders.get(body.orderId);
        if (!order) throw new SimError(404, { error: 'No such order.' });
        if (order.status === 'paid') throw new SimError(409, { error: 'That order is already paid.' });
        const outcome = body.outcome ?? 'captured';
        if (!['captured', 'failed', 'authorized'].includes(outcome)) throw new SimError(400, { error: 'outcome is captured, failed or authorized.' });
        const amount = Number.isInteger(body.amount) ? body.amount : order.amount;
        const { fee, tax } = feeOf(amount);
        const payment = {
          id: nextId('pay'), entity: 'payment', amount, currency: order.currency, status: outcome, order_id: order.id, method: body.method ?? 'upi', amount_refunded: 0, refund_status: null,
          captured: outcome === 'captured', fee: outcome !== 'captured' || body.zeroFee ? 0 : body.noFee ? null : fee + tax, tax: outcome !== 'captured' || body.zeroFee ? 0 : body.noFee ? null : tax,
          error_code: outcome === 'failed' ? 'BAD_REQUEST_ERROR' : null, error_description: outcome === 'failed' ? 'Payment failed' : null, created_at: seconds(sim.clock.now()), owner: order.owner,
        };
        payments.set(payment.id, payment);
        order.attempts += 1;
        if (outcome === 'captured') settle(order, payment);
        const secret = order.owner === 'platform' ? keySecret : `sim-own-key-secret-${order.owner}`;
        const signature = crypto.createHmac('sha256', secret).update(`${order.id}|${payment.id}`).digest('hex');
        const wantsWebhook = body.webhook ?? Boolean(order.owner === 'platform' ? hooks.url : ownWebhooks.get(order.owner));
        const webhooks = wantsWebhook ? await paymentEvents(order, payment, body) : [];
        return { payment: publicView(payment), signature, webhooks };
      });
      on('POST', '/payments/fee', ({ body }) => {
        const payment = payments.get(body.paymentId);
        if (!payment) throw new SimError(404, { error: 'No such payment.' });
        const { fee, tax } = feeOf(payment.amount);
        Object.assign(payment, { fee: fee + tax, tax });
        return { payment: publicView(payment) };
      });
      on('POST', '/quirks', ({ body }) => {
        for (const [key, value] of Object.entries(body ?? {})) {
          if (!Object.hasOwn(quirks, key)) throw new SimError(400, { error: `Unknown quirk "${key}".` });
          if (key === 'reverseAll' && !['refund', 'whole', 'prorata'].includes(value)) throw new SimError(400, { error: 'reverseAll is refund, whole or prorata.' });
          if (key !== 'reverseAll' && typeof value !== 'boolean') throw new SimError(400, { error: `${key} is true or false.` });
          quirks[key] = value;
        }
        return { quirks: { ...quirks } };
      });
      on('POST', '/capture', async ({ body }) => {
        const payment = payments.get(body.paymentId);
        if (!payment) throw new SimError(404, { error: 'No such payment.' });
        if (payment.status !== 'authorized') throw new SimError(409, { error: 'Only an authorized payment can be captured.' });
        const order = orders.get(payment.order_id);
        Object.assign(payment, { status: 'captured', captured: true });
        settle(order, payment);
        return { payment: publicView(payment), webhooks: await paymentEvents(order, payment, body) };
      });
      on('POST', '/accounts/kyc', async ({ body }) => {
        const account = accounts.get(body.id);
        if (!account) throw new SimError(404, { error: 'No such linked account.' });
        if (!['created', 'under_review', 'needs_clarification', 'activated', 'rejected', 'suspended'].includes(body.status)) throw new SimError(400, { error: 'Unknown account status.' });
        account.status = body.status;
        if (['needs_clarification', 'rejected', 'suspended'].includes(body.status)) account.status_details = { reason: body.status, description: String(body.reason ?? 'The details given could not be verified.') };
        else delete account.status_details;
        const webhook = await sendEvent(`account.${body.status}`, { account: { entity: account } }, 'platform', body);
        return { account, webhook };
      });
      on('POST', '/transfers/settle', ({ body }) => moveTransfer(body, 'processed', 'transfer.processed'));
      on('POST', '/transfers/fail', ({ body }) => moveTransfer(body, 'failed', 'transfer.failed'));
      on('POST', '/oauth/code', ({ body }) => {
        const accountId = body.accountId ?? nextId('acc');
        const code = `code_${crypto.randomBytes(8).toString('hex')}`;
        codes.set(code, accountId);
        return { code, accountId, keySecret: `sim-own-key-secret-${accountId}` };
      });
      on('GET', '/state', () => ({ bills: [...invoices.values()].filter((i) => !i.subscription_id).map(billView), subscriptions: [...subscriptions.values()].map(subscriptionView), addons: [...addons.values()], plans: [...plans.values()], customers: [...customers.values()], orders: [...orders.values()].map(publicView), payments: [...payments.values()].map(publicView), refunds: [...refunds.values()].map(publicView), transfers: [...transfers.values()], reversals: [...reversals.values()], accounts: [...accounts.values()] }));
    },
  });

  /** A one-off bill as Razorpay shows it: one past its expire_by, still unpaid, has expired. */
  const billView = (bill) => {
    if (bill.status === 'issued' && bill.expire_by && bill.expire_by <= seconds(sim.clock.now())) bill.status = 'expired';
    return { ...bill };
  };
  const subscriptionView = ({ scheduled_plan_id: _scheduled, cancel_at_cycle_end: _atEnd, ...rest }) => rest;

  function settle(order, payment) {
    Object.assign(order, { status: 'paid', amount_paid: payment.amount, amount_due: Math.max(0, order.amount - payment.amount) });
    for (const wanted of order.wanted) {
      const transfer = { id: nextId('trf'), entity: 'transfer', source: payment.id, recipient: wanted.account, amount: wanted.amount, amount_reversed: 0, currency: 'INR', status: 'created', created_at: seconds(sim.clock.now()) };
      transfers.set(transfer.id, transfer);
    }
  }

  /** One event, in Razorpay's envelope. The bytes are made without the helper fields, and signed exactly as sent. */
  async function sendEvent(event, payload, owner = 'platform', { duplicates, hold, signature, eventId } = {}) {
    // 'billing' is Bhava's own account too, at its own address with its own secret.
    const own = owner === 'platform' ? null : owner === 'billing' ? (billingUrl ? { url: billingUrl, secret: billingWebhookSecret } : null) : ownWebhooks.get(owner);
    if (owner !== 'platform' && !own) return { delivered: false, reason: 'no_webhook_url' };
    const id = eventId ?? nextId('evt');
    const envelope = { entity: 'event', account_id: owner === 'platform' || owner === 'billing' ? 'acc_platform' : owner, event, contains: Object.keys(payload), payload, created_at: seconds(sim.clock.now()) };
    const raw = JSON.stringify(envelope);
    const marked = { ...envelope };
    Object.defineProperties(marked, { __secret: { value: own?.secret ?? webhookSecret, enumerable: false }, __eventId: { value: id, enumerable: false } });
    const sent = await hooks.send(marked, { raw, duplicates, hold, signature, url: own ? own.url : hooks.url });
    return { ...sent, eventId: id, event };
  }

  async function paymentEvents(order, payment, options) {
    const entity = { payment: { entity: publicView(payment) } };
    const out = [];
    if (payment.status === 'captured') {
      out.push(await sendEvent('payment.captured', entity, order.owner, options));
      const { wanted: _wanted, ...orderView } = publicView(order);
      out.push(await sendEvent('order.paid', { ...entity, order: { entity: orderView } }, order.owner, options));
    } else if (payment.status === 'failed') out.push(await sendEvent('payment.failed', entity, order.owner, options));
    else out.push(await sendEvent('payment.authorized', entity, order.owner, options));
    return out;
  }

  async function moveTransfer(body, status, event) {
    const transfer = transfers.get(body.id);
    if (!transfer) throw new SimError(404, { error: 'No such transfer.' });
    transfer.status = status;
    return { transfer, webhook: await sendEvent(event, { transfer: { entity: transfer } }, 'platform', body) };
  }

  return Object.assign(sim, { webhooks: hooks, keyId, keySecret, webhookSecret, billingWebhookSecret, partner });
}
