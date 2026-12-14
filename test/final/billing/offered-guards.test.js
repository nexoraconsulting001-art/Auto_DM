// REFERRAL-AND-GUARDS (2026-12-14): what the billing screens no longer offer (plans.offered, addons.offered, migration 1053:
// the app plans t4 and t5, every add-on but extra DMs and an extra team member) is not bought by a direct call either.
// billing.change refuses a plan that is not offered unless it is the business's own plan; billing.addItem refuses an add-on
// that is not offered, while one already held keeps running. Upgrade prompts (entitlements.lowestPlan) name only offered
// plans: a feature only a hidden plan has is "not available yet", never "upgrade to t4".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PLAN_NOT_YET_MESSAGE } from '../../../src/contracts/api/index.js';
import { item, openBilling } from '../../p7/billing/support.js';

const refusedAsNotOffered = (res, what) => {
  assert.equal(res.status, 409, `${what}: ${res.text}`);
  assert.equal(res.json.code, 'conflict', what);
  assert.match(res.json.error ?? res.json.message ?? '', /isn’t available/, what);
};

test('billing.change refuses a plan that is not offered, and allows every offered plan', async (t) => {
  const w = await openBilling(t);
  const shop = await w.business({ plan: 'free', state: '29' });
  for (const hidden of ['t4', 't5']) {
    refusedAsNotOffered(await shop.change(hidden), hidden);
    refusedAsNotOffered(await shop.change(hidden, 'yearly'), `${hidden} yearly`);
  }
  assert.equal((await shop.tenantRow()).plan, 'free', 'nothing changed');
  assert.equal(await shop.sub(), undefined, 'no subscription was started for a hidden plan');

  await shop.subscribe('t1');
  refusedAsNotOffered(await shop.change('t4'), 't4 from t1');
  const up = await shop.change('t2');
  assert.equal(up.status, 200, up.text);

  // Offered again by the Platform Console, it can be chosen again.
  await w.offer({ plans: ['t4'] });
  const back = await shop.change('t4');
  assert.equal(back.status, 200, back.text);
});

test('a business on a plan that is no longer offered keeps it: it may stay on it, change its cycle, and leave it', async (t) => {
  const w = await openBilling(t);
  const shop = await w.business({ plan: 't4', state: '29' });
  const same = await shop.change('t4', 'yearly');
  assert.notEqual(same.json?.reason, 'not_offered', same.text);
  assert.notEqual(same.status, 409, same.text);
  // Another hidden plan is still refused, and an offered one is not.
  refusedAsNotOffered(await shop.change('t5'), 't5 from t4');
  const down = await shop.change('t3');
  assert.equal(down.status, 200, down.text);
  // The catalog still shows the business its own plan, and no other hidden one.
  const catalog = await shop.api('GET', '/billing/catalog');
  assert.deepEqual(catalog.json.plans.map((p) => p.code), ['free', 't1', 't2', 't3', 't4']);
});

test('billing.items refuses an add-on that is not offered; one already held keeps running and a repeated request answers it', async (t) => {
  const w = await openBilling(t);
  const shop = await w.business({ state: '29' });
  await shop.subscribe('t1');

  for (const code of ['whatsapp', 'ai_replies', 'story_dm_triggers', 'reel_management', 'setup_automation', 'setup_app_android']) {
    refusedAsNotOffered(await shop.api('POST', '/billing/items', item(code)), code);
  }
  assert.equal((await w.sql('SELECT count(*)::int AS n FROM subscription_items WHERE tenant_id = $1', [shop.tenant.id]))[0].n, 0, 'nothing was added');
  assert.equal((await w.sql(`SELECT count(*)::int AS n FROM billing_charges WHERE tenant_id = $1 AND kind = 'item'`, [shop.tenant.id]))[0].n, 0, 'no bill was opened');

  // The offered ones are bought as before.
  for (const code of ['dm_pack', 'extra_seat']) {
    const res = await shop.buy(code);
    assert.equal(res.status, 201, `${code}: ${res.text}`);
  }

  // WhatsApp bought while it was offered, then hidden: it keeps running, and the same request again is the same item.
  await w.offer({ addons: ['whatsapp'] });
  const request = item('whatsapp');
  const bought = await shop.api('POST', '/billing/items', request);
  assert.equal(bought.status, 201, bought.text);
  await shop.pay(bought.json.item.id);
  await w.sql(`UPDATE addons SET offered = false WHERE code = 'whatsapp'`);
  const again = await shop.api('POST', '/billing/items', request);
  assert.deepEqual([again.status, again.json.item.id], [201, bought.json.item.id], again.text);
  const plan = await shop.api('GET', '/billing');
  assert.equal(plan.status, 200, plan.text);
  assert.ok(plan.json.items.some((i) => i.code === 'whatsapp'), 'the held add-on is still listed');
  assert.equal((await w.one(`SELECT enabled FROM tenant_features WHERE tenant_id = $1 AND feature = 'whatsapp_automation'`, [shop.tenant.id])).enabled, true, 'and still on');
  // A new purchase of it is refused.
  refusedAsNotOffered(await shop.api('POST', '/billing/items', item('whatsapp')), 'whatsapp again');
});

test('upgrade prompts name only offered plans: a feature only a hidden plan has is "not available yet"', async (t) => {
  const w = await openBilling(t);
  const shop = await w.business({ plan: 't1', state: '29' });
  const repos = () => w.app.ctx.repos;

  // loyalty is on t4 and t5 only (t3 had it as an add-on, no longer offered).
  assert.deepEqual(await shop.in(() => repos().entitlements.lowestPlan(['loyalty'])), { notYet: true });
  const loyalty = await shop.api('GET', '/loyalty/settings');
  assert.deepEqual([loyalty.status, loyalty.json.code], [403, 'plan.feature_off'], loyalty.text);
  assert.equal(loyalty.json.error ?? loyalty.json.message, PLAN_NOT_YET_MESSAGE);
  assert.equal(loyalty.json.plan, undefined, 'no plan is named');
  assert.equal(/t4|t5/.test(loyalty.text), false, loyalty.text);
  const [t4Name] = await w.sql(`SELECT name FROM plans WHERE code = 't4'`);
  assert.equal(loyalty.text.includes(t4Name.name), false, 'the hidden plan is not named');

  // The app plans' features too.
  assert.deepEqual(await shop.in(() => repos().entitlements.lowestPlan(['app.android', 'app.ios'])), { notYet: true });

  // A feature an offered plan has still names the lowest offered one.
  const [t2Name] = await w.sql(`SELECT name FROM plans WHERE code = 't2'`);
  assert.deepEqual(await shop.in(() => repos().entitlements.lowestPlan(['lead_form'])), { code: 't2', name: t2Name.name });
  const leadForm = await shop.api('PATCH', '/lead-forms', {});
  assert.equal(leadForm.status, 403, leadForm.text);
  assert.equal(leadForm.json.plan, 't2');
  assert.ok(String(leadForm.json.error ?? leadForm.json.message).includes(t2Name.name), leadForm.text);

  // Offered again, t4 is named again.
  await w.offer({ plans: ['t4'] });
  assert.deepEqual(await shop.in(() => repos().entitlements.lowestPlan(['loyalty'])), { code: 't4', name: t4Name.name });
});

// REVIEW-FIX-PIECE-C-2026-12-14: nothing that is not offered can still be paid. A repeated request for an add-on that is
// no longer offered answers no checkout for its unpaid purchase (it is ended, its bill cancelled), while a held one stays
// as it is. The renewals job ends what was started before the plan or add-on stopped being offered: an open upgrade bill,
// an unpaid first subscription, an unpaid add-on purchase and a downgrade scheduled for the period's end.
test('a repeated request for an add-on no longer offered answers no checkout for its unpaid purchase', async (t) => {
  const w = await openBilling(t);
  const shop = await w.business({ state: '29' });
  await shop.subscribe('t1');
  await w.offer({ addons: ['whatsapp'] });
  const request = item('whatsapp');
  const started = await shop.api('POST', '/billing/items', request);
  assert.equal(started.status, 201, started.text);
  assert.ok(started.json.checkoutUrl, 'a checkout while it was offered');
  await w.sql(`UPDATE addons SET offered = false WHERE code = 'whatsapp'`);

  refusedAsNotOffered(await shop.api('POST', '/billing/items', request), 'the same request again');
  const [line] = await w.sql('SELECT granted_at, ends_at FROM subscription_items WHERE tenant_id = $1 AND id = $2', [shop.tenant.id, started.json.item.id]);
  assert.deepEqual([line.granted_at, Boolean(line.ends_at)], [null, true], 'the unpaid purchase is ended');
  const bills = (await shop.bills()).filter((b) => Number(b.item_id) === started.json.item.id);
  assert.deepEqual(bills.map((b) => b.status), ['cancelled'], 'and its bill can no longer be paid');
  assert.equal((await w.one(`SELECT count(*)::int AS n FROM tenant_features WHERE tenant_id = $1 AND feature = 'whatsapp_automation' AND enabled`, [shop.tenant.id])).n, 0);
});

test('renewals end what was started before it stopped being offered: an upgrade bill, a first subscription, an add-on purchase, a scheduled downgrade', async (t) => {
  const w = await openBilling(t);
  await w.offer({ plans: ['t4', 't5'], addons: ['whatsapp'] });

  // An upgrade to t4 waiting for its payment.
  const up = await w.business({ state: '29' });
  await up.subscribe('t3');
  const asked = await up.change('t4');
  assert.equal(asked.status, 200, asked.text);
  const [upgradeBill] = (await up.bills()).filter((b) => b.kind === 'plan');
  assert.equal(upgradeBill.status, 'open');
  // A purchase of WhatsApp waiting for its payment.
  const buying = await up.api('POST', '/billing/items', item('whatsapp'));
  assert.equal(buying.status, 201, buying.text);

  // A first subscription to t4, never paid.
  const first = await w.business({ state: '29' });
  assert.equal((await first.change('t4')).status, 200);
  assert.equal((await first.sub()).plan, 't4');

  // A downgrade from t5 to t4 at the period's end.
  const down = await w.business({ state: '29' });
  await down.subscribe('t5');
  const later = await down.change('t4');
  assert.deepEqual([later.status, later.json.effective], [200, 'period_end'], later.text);
  assert.equal((await down.sub()).next_plan, 't4');

  // A business on t4 itself keeps it.
  const kept = await w.business({ state: '29' });
  await kept.subscribe('t4');

  await w.sql(`UPDATE plans SET offered = false WHERE code IN ('t4', 't5')`);
  await w.sql(`UPDATE addons SET offered = false WHERE code = 'whatsapp'`);
  const done = await w.billing.renewals();
  assert.equal(done.failed, 0, JSON.stringify(done));

  assert.equal((await w.one('SELECT status FROM billing_charges WHERE id = $1', [upgradeBill.id])).status, 'cancelled', 'the upgrade bill can no longer be paid');
  assert.equal((await up.tenantRow()).plan, 't3');
  const [purchase] = await w.sql('SELECT granted_at, ends_at FROM subscription_items WHERE tenant_id = $1 AND id = $2', [up.tenant.id, buying.json.item.id]);
  assert.deepEqual([purchase.granted_at, Boolean(purchase.ends_at)], [null, true], 'the unpaid add-on purchase is ended');
  assert.deepEqual((await up.bills()).filter((b) => b.kind === 'item').map((b) => b.status), ['cancelled']);

  const firstSub = await first.sub();
  assert.deepEqual([firstSub.status, firstSub.provider_cancel_pending], ['cancelled', null], 'the unpaid first subscription is cancelled, at the provider too');
  assert.equal((await first.tenantRow()).plan, 'free');

  const downSub = await down.sub();
  assert.deepEqual([downSub.plan, downSub.next_plan, downSub.status], ['t5', null, 'active'], 'the downgrade to a hidden plan is called off; the business keeps its own plan');

  const keptSub = await kept.sub();
  assert.deepEqual([keptSub.plan, keptSub.status], ['t4', 'active'], 'a business on the plan itself keeps it');

  // Run again: nothing more to do.
  assert.equal((await w.billing.renewals()).failed, 0);
  assert.equal((await down.sub()).next_plan, null);
});
