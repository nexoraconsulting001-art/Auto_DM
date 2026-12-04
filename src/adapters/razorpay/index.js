import { DEFAULT_TIMEOUT_MS, ProviderError, createHttp, hmac, providerUrl, sameBytes } from '../http.js';

/**
 * Razorpay (PRD 9.6 to 9.8): one interface, two ways to be the merchant.
 *
 *   route    Bhava's own account, with Route: each captured payment is split by a transfer to the seller's linked account,
 *            and a refund takes back the matching part of that transfer. The default (PAYMENT_MODE=managed).
 *   partner  The seller's own account, connected by Partner OAuth (or its own keys from repos.gatewayKeys). No Route.
 *
 * ctx.providers.razorpay is { route, partner, forMode(mode), default, defaultMode, verifyWebhook, verifyCheckout }. The payments module picks
 * by the business's payment_settings.mode ('managed' is route, 'own' is partner), falling back to config.paymentMode.
 *
 * Both implementations answer the same calls. `account` says whose money it is:
 *   route:    { linkedAccountId }                       the seller's Route linked account
 *   partner:  { accessToken } or { keyId, keySecret }   the seller's own credentials, decrypted by the caller
 *
 *   createOrder(account, { amountPaise, receipt, notes? })                -> { id, amountPaise, status, keyId }
 *       The exact amount in paise; the receipt is the order number. route adds the transfer to the linked account for the
 *       full amount: the gateway fee is the seller's, taken at payout, and Bhava takes nothing.
 *   fetchOrder(account, gatewayOrderId)                                   -> { id, amountPaise, amountPaidPaise, status }
 *   orderPayments(account, gatewayOrderId)                                -> [payment]         (the reconciliation job, S-26)
 *   fetchPayment(account, gatewayPaymentId)                               -> payment
 *   refund(account, gatewayPaymentId, { amountPaise, idempotencyKey, notes? }) -> { id, status, amountPaise, reversal, duplicates }
 *       route asks Route to reverse the transfer (reversal: { id, amountPaise } as Razorpay reports it, or null when the answer
 *       does not carry it); partner has reversal: null (S-76). The key goes in the refund's notes as well as in the
 *       X-Refund-Idempotency header, and the payment's refunds are looked up by it (or by notes.refund) first: a refund
 *       already made for it is answered instead of a second one, whatever Razorpay does with the header (R10-PAY M1).
 *       duplicates lists any further refunds (not failed) carrying the same key: a second refund at the gateway for one of
 *       ours, for the caller to raise. The ask itself is sent once (only a 429 is tried again); a lost answer is the
 *       caller's to look up later through this same call.
 *   paymentRefunds(account, gatewayPaymentId) -> [{ id, status, amountPaise, paymentId, notes }]   newest first
 *   fetchRefund(account, gatewayPaymentId, refundId)                      -> { id, status, amountPaise }
 *   checkoutOptions(account, { gatewayOrderId, amountPaise, display })    -> what Razorpay Checkout is opened with, in the seller's
 *       name, logo and colour (S-71). Nothing in it is the page's to change: the gateway order holds the amount.
 *
 * payment is { id, orderId, status: 'created' | 'authorized' | 'captured' | 'failed', amountPaise, method, feePaise, taxPaise,
 * amountRefundedPaise, transfers? }.
 *
 * route only: createLinkedAccount({ email, phone, legalName, businessType, contactName, reference }) -> { id, status },
 *             fetchLinkedAccount(id) -> { id, status, reason }: the account's KYC state (KYC_STATES in src/contracts/onboarding.js:
 *             created, under_review, needs_clarification, activated, rejected, suspended) and, for needs_clarification and
 *             rejected, Razorpay's own reason. kycLink(id) -> { url }: Razorpay's hosted page where the owner completes KYC, so no
 *             KYC detail passes through Bhava. Status names, the reason's field and the hosted link are to confirm against the live API.
 *             fetchTransfer(id) -> { id, status, amountPaise, amountReversedPaise }.
 * partner only: authorizeUrl({ state, redirectUri }) and exchangeCode({ code, redirectUri }) -> { accessToken, refreshToken, expiresAt, accountId },
 *               refreshToken(refreshToken) -> the same.
 *
 * Signatures (never throw; false on anything missing or malformed):
 *   verifyCheckout({ gatewayOrderId, gatewayPaymentId, signature }, keySecret)   what the shopper's browser brings back (S-19, S-20)
 *   verifyWebhook(rawBody, signatureHeader, webhookSecret)                       X-Razorpay-Signature over the exact bytes (S-25)
 *
 * billing (Phase 7, PRD 5.12): Razorpay Subscriptions on Bhava's own account, for what a business pays Bhava. ctx.providers.razorpay.billing:
 *
 *   createCustomer({ name, email, phone, reference })                       -> { id }              the same customer for the same email and phone
 *   ensurePlan({ code, cycle, amountPaise, name })                          -> { id }              a provider plan for one price: prices are our rows
 *                                                                                                  (plan_prices), so the caller keeps the id in provider_plans
 *   createSubscription({ customerId, planId, totalCount?, startAt?, notes }) -> subscription        notes carry our business id; nothing else names it
 *   changeSubscription(id, { planId, at: 'now' | 'cycle_end' })             -> subscription        an upgrade is 'now', a downgrade 'cycle_end'
 *   addCharge(id, { name, amountPaise, quantity?, idempotencyKey, since? }) -> { id, amountPaise, quantity }   a one-off line on the next charge. The
 *                                                                                                  same key answers the same line: it is looked for first,
 *                                                                                                  among add-ons made from `since` (the first attempt) on
 *   cancel(id, { atCycleEnd? })                                             -> subscription
 *   fetch(id)                                                               -> subscription
 *   entity(id)                                                              -> Razorpay's subscription entity as a webhook carries it
 *   invoices(id, { count? })                                                -> [invoice entity], newest first: one per renewal, with its
 *                                                                                                  payment_id and status ('paid', 'issued', ...)
 *   fetchPayment(paymentId)                                                 -> Razorpay's payment entity as a webhook carries it
 *                                                                                                  (the last three for the billing reconcile, R6-RECON-1)
 *   createBill({ customerId, receipt, description?, lines: [{ name, amountPaise }], expireBy?, notes? }) -> bill
 *       a one-off Razorpay invoice outside the subscription (an add-on bought now, the monthly pass-through bill, M-1/M-2),
 *       paid on its hosted page (shortUrl). The receipt is the key: the same receipt answers the same bill.
 *   findBill(receipt) -> bill | null     fetchBill(id) -> bill     billEntity(id) -> the invoice entity     cancelBill(id) -> bill
 *       bill is { id, status, receipt, amountPaise, paymentId, shortUrl }; a paid bill cannot be cancelled
 *   verifyWebhook(rawBody, signatureHeader)                                 with RAZORPAY_BILLING_WEBHOOK_SECRET; false on anything missing
 *
 * subscription is { id, status, planId, customerId, currentStart, currentEnd, paidCount, hostedUrl, notes }. hostedUrl is Razorpay's
 * own page, where the payer authorises the mandate or changes the card: no card data ever reaches Bhava. Money is integer paise.
 * The keys are RAZORPAY_BILLING_KEY_ID and RAZORPAY_BILLING_KEY_SECRET, or Bhava's main keys when those are empty.
 *
 * route also has settlementReport(account, { year, month }) -> [{ kind: 'transfer' | 'reversal', id, amountPaise, feePaise, taxPaise,
 * paymentId, transferId, settlementId, settled, at }]: what Razorpay says it settled to one linked account in a month, which the
 * monthly statement is reconciled against (F-83).
 *
 * Every call has a 10 s timeout and follows no redirect. RAZORPAY_BASE_URL points at tools/sim/razorpay, which is refused when
 * NODE_ENV=production; any other host that isn't Razorpay's throws at start-up. Failures are ProviderError (src/adapters/http.js):
 * a refund or order whose answer was lost has delivery 'unknown'; a refund is then looked up before it is ever asked again.
 */
export const RAZORPAY_HOST = 'https://api.razorpay.com';
export const RAZORPAY_AUTH_HOST = 'https://auth.razorpay.com';

const basic = (id, secret) => `Basic ${Buffer.from(`${id}:${secret}`).toString('base64')}`;
const codeOf = (body) => body?.error?.code ?? '';

const toPayment = (p) => ({
  id: p.id,
  orderId: p.order_id ?? null,
  status: p.status,
  amountPaise: p.amount,
  currency: p.currency,
  method: p.method ?? '',
  // Not given is not 0: a captured payment whose fee Razorpay has not reported keeps null (R10-PAY M2).
  feePaise: Number.isSafeInteger(p.fee) ? p.fee : null,
  taxPaise: Number.isSafeInteger(p.tax) ? p.tax : null,
  amountRefundedPaise: p.amount_refunded ?? 0,
  errorCode: p.error_code ?? '',
});
const toOrder = (o, keyId) => ({ id: o.id, amountPaise: o.amount, amountPaidPaise: o.amount_paid ?? 0, status: o.status, receipt: o.receipt ?? '', keyId });
const toRefund = (r) => ({ id: r.id, status: r.status, amountPaise: r.amount, paymentId: r.payment_id });
const toReversal = (body) => {
  const reversal = body?.reversal ?? body?.reversals?.[0] ?? null;
  return reversal && Number.isSafeInteger(reversal.amount) ? { id: reversal.id ?? null, amountPaise: reversal.amount, transferId: reversal.transfer_id ?? null } : null;
};
const REFUND_PAGE = 100;
const REFUND_PAGES = 10;

/** Every refund of one payment, newest first, page by page until one comes back short. */
async function listRefunds(request, headers, gatewayPaymentId) {
  const all = [];
  for (let page = 0; page < REFUND_PAGES; page++) {
    const { body } = await request('GET', `/v1/payments/${encodeURIComponent(gatewayPaymentId)}/refunds`, { headers, query: { count: REFUND_PAGE, skip: page * REFUND_PAGE }, retries: 2 });
    const items = body?.items ?? [];
    for (const r of items) all.push({ ...toRefund(r), notes: r.notes && typeof r.notes === 'object' && !Array.isArray(r.notes) ? r.notes : {}, raw: r });
    if (items.length < REFUND_PAGE) break;
  }
  return all;
}

/**
 * A refund made at most once (R10-PAY M1): the payment's refunds are read first, and one carrying this key (notes.key), or
 * this refund of ours (notes.refund), that has not failed is answered. Only when none is found is the refund asked for,
 * once. A failed lookup is reported as delivery 'unknown': nothing is known, so the caller keeps the refund waiting.
 */
async function refundOnce(request, { headers, gatewayPaymentId, amountPaise, idempotencyKey, notes, extra }) {
  const key = need(idempotencyKey, 'an idempotency key');
  const ours = notes?.refund === undefined || notes?.refund === null ? null : String(notes.refund);
  let found;
  try {
    found = (await listRefunds(request, headers, gatewayPaymentId)).filter((r) => r.status !== 'failed' && (r.notes?.key === key || (ours !== null && String(r.notes?.refund ?? '') === ours)));
  } catch (err) {
    if (!(err instanceof ProviderError)) throw err;
    throw new ProviderError({ provider: 'razorpay', kind: err.kind, status: err.status, code: 'refund_lookup_failed', delivery: 'unknown' });
  }
  if (found.length) {
    // Oldest first: the first made is ours, any other is a duplicate.
    const [first, ...rest] = found.reverse();
    return { ...toRefund(first.raw), reversal: toReversal(first.raw), duplicates: rest.map((r) => ({ id: r.id, amountPaise: r.amountPaise, status: r.status })) };
  }
  const { body } = await request('POST', `/v1/payments/${encodeURIComponent(gatewayPaymentId)}/refund`, {
    headers: { ...headers, 'x-refund-idempotency': key },
    json: { amount: amountPaise, ...extra, notes: { ...notes, key } },
    retries: 2,
    retryOn: ['throttled'],
  });
  return { ...toRefund(body), reversal: toReversal(body), duplicates: [] };
}
const toTransfer = (t) => ({ id: t.id, recipient: t.recipient, amountPaise: t.amount ?? 0, amountReversedPaise: t.amount_reversed ?? 0, status: String(t.status ?? '') });
const toDate = (seconds) => (Number(seconds) > 0 ? new Date(Number(seconds) * 1000) : null);
const toSubscription = (s) => ({
  id: s.id,
  status: s.status,
  planId: s.plan_id,
  customerId: s.customer_id ?? null,
  currentStart: toDate(s.current_start),
  currentEnd: toDate(s.current_end),
  paidCount: s.paid_count ?? 0,
  hostedUrl: s.short_url ?? '',
  notes: s.notes ?? {},
});

/** A one-off bill: status 'draft' | 'issued' | 'partially_paid' | 'paid' | 'cancelled' | 'expired'. */
const toBill = (i) => ({ id: i.id, status: i.status, receipt: i.receipt ?? '', amountPaise: i.amount ?? 0, paymentId: i.payment_id ?? null, shortUrl: i.short_url ?? '' });

export function verifyCheckout({ gatewayOrderId, gatewayPaymentId, signature } = {}, keySecret) {
  if (!keySecret || typeof gatewayOrderId !== 'string' || typeof gatewayPaymentId !== 'string' || typeof signature !== 'string') return false;
  return sameBytes(signature, hmac(keySecret, `${gatewayOrderId}|${gatewayPaymentId}`));
}

export function verifyWebhook(rawBody, signatureHeader, webhookSecret) {
  if (!webhookSecret || !Buffer.isBuffer(rawBody) || typeof signatureHeader !== 'string') return false;
  return sameBytes(signatureHeader, hmac(webhookSecret, rawBody));
}

function common(request, { authFor, keyIdFor }) {
  return {
    async fetchOrder(account, gatewayOrderId) {
      const { body } = await request('GET', `/v1/orders/${encodeURIComponent(gatewayOrderId)}`, { headers: authFor(account), retries: 2 });
      return toOrder(body, keyIdFor(account));
    },
    async orderPayments(account, gatewayOrderId) {
      const { body } = await request('GET', `/v1/orders/${encodeURIComponent(gatewayOrderId)}/payments`, { headers: authFor(account), retries: 2 });
      return (body?.items ?? []).map(toPayment);
    },
    async fetchPayment(account, gatewayPaymentId) {
      const { body } = await request('GET', `/v1/payments/${encodeURIComponent(gatewayPaymentId)}`, { headers: authFor(account), retries: 2 });
      return toPayment(body);
    },
    async fetchRefund(account, gatewayPaymentId, refundId) {
      const { body } = await request('GET', `/v1/payments/${encodeURIComponent(gatewayPaymentId)}/refunds/${encodeURIComponent(refundId)}`, { headers: authFor(account), retries: 2 });
      return { ...toRefund(body), reversal: toReversal(body) };
    },
    async paymentRefunds(account, gatewayPaymentId) {
      return (await listRefunds(request, authFor(account), gatewayPaymentId)).map(({ raw: _raw, ...r }) => r);
    },
    checkoutOptions(account, { gatewayOrderId, amountPaise, display = {} }) {
      return {
        key: keyIdFor(account),
        order_id: gatewayOrderId,
        amount: amountPaise,
        currency: 'INR',
        name: display.name ?? '',
        image: display.image ?? '',
        theme: { color: display.color ?? '' },
      };
    },
  };
}

function need(value, what) {
  if (!value) throw new Error(`Razorpay needs ${what}`);
  return value;
}

/** Bhava's account with Route. */
/** A linked account as the onboarding checklist reads it. An unknown status is kept as it came, so a new one is seen and not guessed. */
const toLinkedAccount = (body) => ({
  id: body.id,
  status: String(body.status ?? 'created'),
  reason: String(body.status_details?.description ?? body.status_details?.reason ?? body.requirements?.[0]?.description ?? '').slice(0, 300),
});

function createRoute(config, request) {
  const auth = () => ({ authorization: basic(need(config.razorpayKeyId, 'RAZORPAY_KEY_ID'), need(config.razorpayKeySecret, 'RAZORPAY_KEY_SECRET')) });
  const linked = (account) => need(account?.linkedAccountId, 'the seller’s linked account');
  return {
    kind: 'route',
    ...common(request, { authFor: auth, keyIdFor: () => config.razorpayKeyId }),
    /**
     * The gateway order carries no transfer: the gateway's fee is known only once the payment is captured, and the seller
     * gets the sale less that fee (S-70), so the transfer is made after capture with transferPayment.
     */
    async createOrder(account, { amountPaise, receipt, notes = {} }) {
      linked(account);
      const { body } = await request('POST', '/v1/orders', { headers: auth(), json: { amount: amountPaise, currency: 'INR', receipt, notes } });
      return toOrder(body, config.razorpayKeyId);
    },
    /** The Route transfers already made from one captured payment: [{ id, recipient, amountPaise, amountReversedPaise, status }]. */
    async paymentTransfers(account, gatewayPaymentId) {
      linked(account);
      const { body } = await request('GET', `/v1/payments/${encodeURIComponent(gatewayPaymentId)}/transfers`, { headers: auth(), retries: 2 });
      return (body?.items ?? []).map(toTransfer);
    },
    /**
     * Sends `amountPaise` of a captured payment to the seller's linked account. Razorpay takes no idempotency key here, so a
     * transfer already made from this payment to this account is answered instead of a second one: a repeat after a lost
     * answer never pays the seller twice.
     */
    async transferPayment(account, gatewayPaymentId, { amountPaise, notes = {} }) {
      const to = linked(account);
      const made = (await this.paymentTransfers(account, gatewayPaymentId)).find((t) => t.recipient === to);
      if (made) return made;
      const { body } = await request('POST', `/v1/payments/${encodeURIComponent(gatewayPaymentId)}/transfers`, {
        headers: auth(),
        json: { transfers: [{ account: to, amount: amountPaise, currency: 'INR', on_hold: false, notes }] },
      });
      const item = body?.items?.[0] ?? null;
      return item ? toTransfer(item) : null;
    },
    /** Takes `amountPaise` of a transfer back to Bhava's account, e.g. a courier charge taken from the payout. -> { id, amountPaise } */
    async reverseTransfer(account, transferId, { amountPaise, notes = {} }) {
      linked(account);
      const { body } = await request('POST', `/v1/transfers/${encodeURIComponent(transferId)}/reversals`, { headers: auth(), json: { amount: amountPaise, notes } });
      return { id: body?.id ?? null, amountPaise: body?.amount ?? 0 };
    },
    async refund(account, gatewayPaymentId, { amountPaise, idempotencyKey, notes = {} }) {
      linked(account);
      return refundOnce(request, { headers: auth(), gatewayPaymentId, amountPaise, idempotencyKey, notes, extra: { reverse_all: true } });
    },
    async createLinkedAccount({ email, phone, legalName, businessType, contactName, reference }) {
      const { body } = await request('POST', '/v2/accounts', {
        headers: auth(),
        json: { email, phone, type: 'route', reference_id: reference, legal_business_name: legalName, business_type: businessType, contact_name: contactName },
      });
      return toLinkedAccount(body);
    },
    async fetchLinkedAccount(id) {
      const { body } = await request('GET', `/v2/accounts/${encodeURIComponent(id)}`, { headers: auth(), retries: 2 });
      return toLinkedAccount(body);
    },
    async kycLink(id) {
      const { body } = await request('POST', `/v2/accounts/${encodeURIComponent(id)}/onboarding_links`, { headers: auth(), json: {} });
      return { url: String(body?.short_url ?? body?.url ?? '') };
    },
    async settlementReport(account, { year, month }) {
      const { body } = await request('GET', '/v1/settlements/recon/combined', { headers: { ...auth(), 'x-razorpay-account': linked(account) }, query: { year: Number(year), month: Number(month) }, retries: 2 });
      return (body?.items ?? []).map((row) => ({
        kind: row.type, id: row.entity_id, amountPaise: row.amount ?? 0, feePaise: row.fee ?? 0, taxPaise: row.tax ?? 0, paymentId: row.payment_id ?? null,
        transferId: row.transfer_id ?? null, settlementId: row.settlement_id ?? null, settled: Boolean(row.settled), at: toDate(row.created_at),
      }));
    },
    async fetchTransfer(id) {
      const { body } = await request('GET', `/v1/transfers/${encodeURIComponent(id)}`, { headers: auth(), retries: 2 });
      return { id: body.id, status: body.status, amountPaise: body.amount, amountReversedPaise: body.amount_reversed ?? 0, recipient: body.recipient };
    },
  };
}

/** The seller's own account. */
function createPartner(config, request, authRequest) {
  const authFor = (account) => {
    if (account?.accessToken) return { authorization: `Bearer ${account.accessToken}` };
    if (account?.keyId && account?.keySecret) return { authorization: basic(account.keyId, account.keySecret) };
    throw new Error('Razorpay needs the seller’s own account: an access token, or a key id and secret');
  };
  const tokens = (body) => ({ accessToken: body.access_token, refreshToken: body.refresh_token, expiresAt: new Date(Date.now() + (Number(body.expires_in) || 0) * 1000), accountId: body.razorpay_account_id ?? '', publicToken: body.public_token ?? '' });
  return {
    kind: 'partner',
    ...common(request, { authFor, keyIdFor: (account) => account?.keyId ?? account?.publicToken ?? '' }),
    async createOrder(account, { amountPaise, receipt, notes = {} }) {
      const { body } = await request('POST', '/v1/orders', { headers: authFor(account), json: { amount: amountPaise, currency: 'INR', receipt, notes } });
      return toOrder(body, account?.keyId ?? account?.publicToken ?? '');
    },
    async refund(account, gatewayPaymentId, { amountPaise, idempotencyKey, notes = {} }) {
      const answer = await refundOnce(request, { headers: authFor(account), gatewayPaymentId, amountPaise, idempotencyKey, notes, extra: {} });
      return { ...answer, reversal: null };
    },
    authorizeUrl({ state, redirectUri }) {
      const url = new URL(`${authRequest.baseUrl}/authorize`);
      url.search = new URLSearchParams({ client_id: need(config.razorpayPartnerClientId, 'RAZORPAY_PARTNER_CLIENT_ID'), response_type: 'code', redirect_uri: redirectUri, scope: 'read_write', state }).toString();
      return url.href;
    },
    async exchangeCode({ code, redirectUri }) {
      const { body } = await authRequest('POST', '/token', { json: { client_id: need(config.razorpayPartnerClientId, 'RAZORPAY_PARTNER_CLIENT_ID'), client_secret: need(config.razorpayPartnerClientSecret, 'RAZORPAY_PARTNER_CLIENT_SECRET'), grant_type: 'authorization_code', redirect_uri: redirectUri, code } });
      return tokens(body);
    },
    async refreshToken(refreshToken) {
      const { body } = await authRequest('POST', '/token', { json: { client_id: need(config.razorpayPartnerClientId, 'RAZORPAY_PARTNER_CLIENT_ID'), client_secret: need(config.razorpayPartnerClientSecret, 'RAZORPAY_PARTNER_CLIENT_SECRET'), grant_type: 'refresh_token', refresh_token: refreshToken } });
      return tokens(body);
    },
  };
}

const ADDON_PAGE = 100;
const ADDON_PAGES = 50;
const ADDON_SINCE_SLACK_MS = 86_400_000;

/** Subscriptions on Bhava's own account: what a business pays Bhava (PRD 5.12). */
function createBilling(config, request) {
  const auth = () => ({ authorization: basic(need(config.razorpayBillingKeyId || config.razorpayKeyId, 'RAZORPAY_KEY_ID'), need(config.razorpayBillingKeySecret || config.razorpayKeySecret, 'RAZORPAY_KEY_SECRET')) });
  const sub = (id) => `/v1/subscriptions/${encodeURIComponent(need(id, 'a subscription id'))}`;
  const wholePaise = (amount) => {
    if (!Number.isSafeInteger(amount) || amount < 0) throw new Error('Razorpay needs an amount in whole paise');
    return amount;
  };
  /**
   * The add-on of one subscription carrying `key` in its notes, or null. Razorpay's list of add-ons is the whole account's,
   * newest first, in pages (count at most 100), and documents no subscription filter: every page is read until one comes
   * back short, and the subscription is matched here. The account's list only grows, so the search starts at `since`, the
   * earliest a line with this key can have been made (the caller's first attempt; a day earlier for clock differences), with
   * Razorpay's documented `from` (money-6). ADDON_PAGES bounds it; without `since` the whole list is read.
   */
  async function findAddon(subscriptionId, key, since = null) {
    const fromMs = since === null || since === undefined ? NaN : +new Date(since);
    const from = Number.isFinite(fromMs) ? { from: Math.max(0, Math.floor((fromMs - ADDON_SINCE_SLACK_MS) / 1000)) } : {};
    for (let page = 0; page < ADDON_PAGES; page++) {
      const { body } = await request('GET', '/v1/addons', { headers: auth(), query: { count: ADDON_PAGE, skip: page * ADDON_PAGE, ...from }, retries: 2 });
      const items = body?.items ?? [];
      const found = items.find((addon) => addon.subscription_id === subscriptionId && addon.notes?.key === key);
      if (found) return found;
      if (items.length < ADDON_PAGE) return null;
    }
    throw new Error('Too many Razorpay add-ons to look through for a repeat; not adding another');
  }
  /** The one-off bill with this receipt, or null. */
  async function findBill(receipt) {
    const { body } = await request('GET', '/v1/invoices', { headers: auth(), query: { receipt: need(receipt, 'a receipt'), count: 10 }, retries: 2 });
    const found = (body?.items ?? []).find((i) => i?.receipt === receipt && !i.subscription_id);
    return found ? toBill(found) : null;
  }
  return {
    kind: 'billing',
    async createCustomer({ name, email = '', phone = '', reference = '' }) {
      const { body } = await request('POST', '/v1/customers', { headers: auth(), json: { name, email, contact: phone, fail_existing: '0', notes: { reference } }, retries: 2 });
      return { id: body.id };
    },
    async ensurePlan({ code, cycle, amountPaise, name }) {
      if (cycle !== 'monthly' && cycle !== 'yearly') throw new Error('A plan is monthly or yearly');
      const { body } = await request('POST', '/v1/plans', { headers: auth(), json: { period: cycle, interval: 1, item: { name, amount: wholePaise(amountPaise), currency: 'INR' }, notes: { code, cycle } } });
      return { id: body.id };
    },
    async createSubscription({ customerId, planId, totalCount = 120, startAt = null, notes = {} }) {
      const { body } = await request('POST', '/v1/subscriptions', {
        headers: auth(),
        json: { plan_id: need(planId, 'a plan id'), customer_id: need(customerId, 'a customer id'), total_count: totalCount, quantity: 1, customer_notify: 0, ...(startAt ? { start_at: Math.floor(+new Date(startAt) / 1000) } : {}), notes },
      });
      return toSubscription(body);
    },
    async changeSubscription(id, { planId, at = 'now' }) {
      if (at !== 'now' && at !== 'cycle_end') throw new Error('A change happens now or at cycle_end');
      const { body } = await request('PATCH', sub(id), { headers: auth(), json: { plan_id: need(planId, 'a plan id'), schedule_change_at: at, customer_notify: 0 } });
      return toSubscription(body);
    },
    async addCharge(id, { name, amountPaise, quantity = 1, idempotencyKey, since = null }) {
      const key = need(idempotencyKey, 'an idempotency key');
      // Razorpay has no idempotency header for add-ons, so the key rides in the notes and is looked for before a new line is made.
      const found = await findAddon(need(id, 'a subscription id'), key, since);
      const made = found ?? (await request('POST', `${sub(id)}/addons`, { headers: auth(), json: { item: { name, amount: wholePaise(amountPaise), currency: 'INR' }, quantity, notes: { key } } })).body;
      return { id: made.id, amountPaise: made.item?.amount ?? amountPaise, quantity: made.quantity ?? quantity };
    },
    /**
     * Takes back a line not yet charged: by its id, or, when the answer that named it was lost, by its key. Answers whether a
     * line was deleted. A line the provider already charged is refused (a ProviderError, delivery 'none').
     */
    async removeCharge(id, { addonId = null, idempotencyKey = null, since = null } = {}) {
      const target = addonId ?? (idempotencyKey ? (await findAddon(need(id, 'a subscription id'), idempotencyKey, since))?.id : null);
      if (!target) return false;
      await request('DELETE', `/v1/addons/${encodeURIComponent(target)}`, { headers: auth() });
      return true;
    },
    /** One add-on line and the subscription invoice that charged it (invoiceId null while it waits for a charge). */
    async fetchAddon(addonId) {
      const { body } = await request('GET', `/v1/addons/${encodeURIComponent(need(addonId, 'an add-on id'))}`, { headers: auth(), retries: 2 });
      return { id: body.id, subscriptionId: body.subscription_id ?? null, invoiceId: body.invoice_id ?? null };
    },
    async cancel(id, { atCycleEnd = false } = {}) {
      const { body } = await request('POST', `${sub(id)}/cancel`, { headers: auth(), json: { cancel_at_cycle_end: atCycleEnd ? 1 : 0 } });
      return toSubscription(body);
    },
    async fetch(id) {
      const { body } = await request('GET', sub(id), { headers: auth(), retries: 2 });
      return toSubscription(body);
    },
    async entity(id) {
      const { body } = await request('GET', sub(id), { headers: auth(), retries: 2 });
      return body;
    },
    async invoices(id, { count = 10 } = {}) {
      const { body } = await request('GET', '/v1/invoices', { headers: auth(), query: { subscription_id: need(id, 'a subscription id'), count: Math.min(100, Math.max(1, count)) }, retries: 2 });
      return Array.isArray(body?.items) ? body.items : [];
    },
    async fetchPayment(paymentId) {
      const { body } = await request('GET', `/v1/payments/${encodeURIComponent(need(paymentId, 'a payment id'))}`, { headers: auth(), retries: 2 });
      return body;
    },
    /**
     * A one-off bill outside the subscription (M-1, M-2): a Razorpay invoice the customer pays on its hosted page. Razorpay
     * takes no idempotency header here, so the receipt is the key: a bill with this receipt already made is answered instead
     * of a second one. -> bill
     */
    async createBill({ customerId, receipt, description = '', lines, expireBy = null, notes = {} }) {
      const key = need(receipt, 'a receipt');
      const found = await findBill(key);
      if (found) return found;
      if (!Array.isArray(lines) || !lines.length) throw new Error('A bill needs at least one line');
      const { body } = await request('POST', '/v1/invoices', {
        headers: auth(),
        json: {
          type: 'invoice', customer_id: need(customerId, 'a customer id'), currency: 'INR', receipt: key, description, sms_notify: 1, email_notify: 1,
          line_items: lines.map((l) => ({ name: l.name, amount: wholePaise(l.amountPaise), currency: 'INR', quantity: 1 })),
          ...(expireBy ? { expire_by: Math.floor(+new Date(expireBy) / 1000) } : {}), notes: { ...notes, receipt: key },
        },
      });
      return toBill(body);
    },
    findBill: (receipt) => findBill(receipt),
    async fetchBill(id) {
      const { body } = await request('GET', `/v1/invoices/${encodeURIComponent(need(id, 'an invoice id'))}`, { headers: auth(), retries: 2 });
      return toBill(body);
    },
    /** Razorpay's invoice entity as a webhook carries it (the billing reconcile). */
    async billEntity(id) {
      const { body } = await request('GET', `/v1/invoices/${encodeURIComponent(need(id, 'an invoice id'))}`, { headers: auth(), retries: 2 });
      return body;
    },
    /** Ends an unpaid bill: it can no longer be paid. A paid bill is refused (a ProviderError). -> bill */
    async cancelBill(id) {
      const { body } = await request('POST', `/v1/invoices/${encodeURIComponent(need(id, 'an invoice id'))}/cancel`, { headers: auth() });
      return toBill(body);
    },
    verifyWebhook: (rawBody, signatureHeader) => verifyWebhook(rawBody, signatureHeader, config.razorpayBillingWebhookSecret),
  };
}

/** Both implementations, and which is the default. Throws at start-up on a bad address. */
export function createRazorpay(config = {}, { env = process.env } = {}) {
  const baseUrl = providerUrl({ value: config.razorpayBaseUrl, real: RAZORPAY_HOST, name: 'RAZORPAY_BASE_URL', env });
  // With only RAZORPAY_BASE_URL pointed at a simulator, the OAuth calls follow it there.
  const authBaseUrl = providerUrl({ value: config.razorpayAuthBaseUrl || (baseUrl === RAZORPAY_HOST ? '' : baseUrl), real: RAZORPAY_AUTH_HOST, name: 'RAZORPAY_AUTH_BASE_URL', env });
  const timeoutMs = config.providerTimeoutMs || DEFAULT_TIMEOUT_MS;
  const request = createHttp({ provider: 'razorpay', baseUrl, timeoutMs, codeOf });
  const authRequest = Object.assign(createHttp({ provider: 'razorpay', baseUrl: authBaseUrl, timeoutMs, codeOf }), { baseUrl: authBaseUrl });
  const route = createRoute(config, request);
  const partner = createPartner(config, request, authRequest);
  const defaultMode = config.paymentMode === 'own' ? 'own' : 'managed';
  const forMode = (mode) => ((mode ?? defaultMode) === 'own' ? partner : route);
  // The platform's own subscriptions are counted apart from the businesses' payments (provider_calls_total, PlanBillingFailing).
  const billingRequest = createHttp({ provider: 'razorpay_billing', baseUrl, timeoutMs, codeOf });
  return { route, partner, billing: createBilling(config, billingRequest), forMode, defaultMode, default: forMode(defaultMode), verifyCheckout, verifyWebhook };
}
