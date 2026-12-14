// M5 (review-suspicions-verified.md): the invoice of a renewal used to list every add-on line queued at Razorpay, whichever
// payment came in. A payment on a Razorpay invoice made before the line was queued (a retry of a failed renewal) then got our
// invoice for plan + add-on while Razorpay took the plan only, and the next charge, which did take the add-on, got an invoice
// without it. An add-on line goes on the invoice of the payment whose Razorpay invoice charged it, and on no other.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openBilling } from '../../p7/billing/support.js';

test('M5: a queued add-on is invoiced with the payment Razorpay charged it on, not with an earlier invoice paid late', async (t) => {
  const w = await openBilling(t);
  await w.offer({ addons: ['whatsapp'] }); // not offered since 1053; this file is about billing them, not offering them
  const shop = await w.business({ state: '29' });
  await shop.subscribe('t1');
  const planPaise = Number((await shop.payments())[0].amount_paise);
  const bought = await shop.buy('whatsapp');
  assert.equal(bought.status, 201, bought.text);
  const itemId = bought.json.item.id;

  // The period is about to renew: the add-on's next month is queued at Razorpay.
  await w.sql(`UPDATE subscriptions SET current_period_end = now() + interval '1 hour' WHERE tenant_id = $1`, [shop.tenant.id]);
  await w.sql(`UPDATE subscription_items SET billed_through = (SELECT current_period_end FROM subscriptions WHERE tenant_id = $1) WHERE id = $2`, [shop.tenant.id, itemId]);
  assert.equal((await w.billing.renewals()).queued, 1);
  const queued = await w.one('SELECT provider_item_id FROM subscription_items WHERE id = $1', [itemId]);
  assert.match(queued.provider_item_id ?? '', /^ao_/);

  // A retry of an older Razorpay invoice, made before the add-on was queued, is paid: Razorpay took the plan only.
  const s = await shop.sub();
  const rzpSub = (await w.rzp.get('/state')).subscriptions.find((x) => x.id === s.provider_subscription_id);
  const start = Math.floor(Date.now() / 1000);
  const sent = await w.rzp.post('/webhooks/send', {
    accountId: 'billing', event: 'subscription.charged',
    payload: {
      subscription: { entity: { id: s.provider_subscription_id, plan_id: rzpSub.plan_id, status: 'active', current_start: start, current_end: start + 30 * 86_400, notes: { tenant: String(shop.tenant.id) } } },
      payment: { entity: { id: 'pay_old_invoice_retry1', amount: planPaise, status: 'captured', method: 'card', invoice_id: 'inv_before_addon1', created_at: start } },
    },
  });
  assert.equal(sent.status, 200);
  await w.settle();
  const late = (await shop.invoices()).at(-1);
  assert.deepEqual((await shop.lines(late.id)).map((l) => l.code), ['t1'], 'only what that payment carried');
  assert.equal(Number(late.total_paise), planPaise);
  assert.equal((await w.sql(`SELECT * FROM alerts WHERE kind = 'billing.amount_mismatch'`)).length, 0);
  const still = await w.one('SELECT provider_item_id FROM subscription_items WHERE id = $1', [itemId]);
  assert.equal(still.provider_item_id, queued.provider_item_id, 'still waiting at Razorpay, still queued here');

  // The next charge takes the add-on, and its invoice says so.
  const out = await shop.charge();
  assert.equal(out.addons.length, 1);
  const next = (await shop.invoices()).at(-1);
  assert.deepEqual((await shop.lines(next.id)).map((l) => l.code), ['t1', 'whatsapp']);
  assert.equal(Number(next.total_paise), out.payment.amount);
  assert.equal((await w.sql(`SELECT * FROM alerts WHERE kind = 'billing.amount_mismatch'`)).length, 0);
  const billed = await w.one('SELECT provider_item_id, billed_through FROM subscription_items WHERE id = $1', [itemId]);
  assert.equal(billed.provider_item_id, null);
  assert.equal(+new Date(billed.billed_through), out.subscription.current_end * 1000);
});
