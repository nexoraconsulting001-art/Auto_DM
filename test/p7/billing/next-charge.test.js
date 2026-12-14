// What a business will be charged next and what an upgrade costs (PRD 5.12, F-115, M3): the plan at its cycle after the
// offer, each add-on still running at the cycle's months, an offer that covers add-ons too, a line ended at the period's end,
// and an upgrade charged by whole months begun when proration is 'none'.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { item, openBilling } from './support.js';

const share = (paise, bp) => Math.floor((paise * bp + 5000) / 10000);
const periodLeft = (w, shop, { gone, left }) => w.sql(
  `UPDATE subscriptions SET current_period_start = now() - $2::interval, current_period_end = now() + $3::interval WHERE tenant_id = $1`,
  [shop.tenant.id, gone, left],
);

test('the next charge: the yearly plan after the offer, a monthly add-on for twelve months, an offer on add-ons too, and nothing for a line that ends first', async (t) => {
  const w = await openBilling(t);
  // Not offered since migration 1053; offered again here, as the Platform Console can, because this test is about how billing
  // handles it once bought, not about what is offered (test/final/billing/offered-guards.test.js).
  await w.offer({ addons: ['whatsapp'] });
  const shop = await w.business({ state: '29' });
  await shop.subscribe('t1', 'yearly');
  const [first] = await shop.invoices();
  const [planLine] = await shop.lines(first.id);
  assert.equal(planLine.description, 'Automation plan, yearly (12 months for the price of 10)');
  assert.deepEqual([Number(planLine.gross_paise), Number(planLine.discount_paise)], [499_000, share(499_000, 3000)]);
  const planNet = 499_000 - share(499_000, 3000);
  let view = await shop.api('GET', '/billing');
  assert.equal(view.json.nextChargePaise, planNet, 'the plan only');

  const bought = await shop.buy('whatsapp');
  assert.equal(bought.status, 201, bought.text);
  view = await shop.api('GET', '/billing');
  assert.equal(view.json.nextChargePaise, planNet + 99_900 * 12, 'a monthly add-on renews with a yearly plan for its twelve months, and the plan-only offer leaves it whole');
  assert.equal(view.json.items.find((i) => i.code === 'whatsapp').unitPricePaise, 99_900);

  await w.sql(`UPDATE offers SET applies_to = 'plan_and_addons' WHERE code = 'launch'`);
  view = await shop.api('GET', '/billing');
  assert.equal(view.json.nextChargePaise, planNet + 99_900 * 12 - share(99_900 * 12, 3000), 'an offer on plan and add-ons takes its share of the add-on too');

  const [line] = await w.sql(`SELECT id FROM subscription_items WHERE tenant_id = $1 AND addon_code = 'whatsapp'`, [shop.tenant.id]);
  const s = await shop.sub();
  await w.sql(`UPDATE subscription_items SET ends_at = $2 WHERE id = $1`, [line.id, s.current_period_end]);
  view = await shop.api('GET', '/billing');
  assert.equal(view.json.nextChargePaise, planNet, 'a line that ends when the period does is not renewed');
  await w.sql(`UPDATE subscription_items SET ends_at = $2::timestamptz + interval '1 day' WHERE id = $1`, [line.id, s.current_period_end]);
  view = await shop.api('GET', '/billing');
  assert.equal(view.json.nextChargePaise, planNet + 99_900 * 12 - share(99_900 * 12, 3000), 'one that runs past it is');

  // Moving to Free next: nothing more to charge.
  await w.sql(`UPDATE subscriptions SET next_plan = 'free' WHERE tenant_id = $1`, [shop.tenant.id]);
  view = await shop.api('GET', '/billing');
  assert.equal(view.json.nextChargePaise, 0);
});

test('an upgrade with proration none: whole months begun of a yearly plan, the rest of the month of a monthly one, after the offer', async (t) => {
  const w = await openBilling(t);
  await w.sql(`UPDATE billing_settings SET proration = 'none'`);
  const yearly = await w.business({ state: '29' });
  await yearly.subscribe('t1', 'yearly');
  await periodLeft(w, yearly, { gone: '265 days', left: '100 days' });
  const up = await yearly.change('t2');
  assert.equal(up.status, 200, up.text);
  const [bill] = (await yearly.bills()).filter((b) => b.kind === 'plan');
  const [line] = bill.lines;
  const full = 1_499_000 - 499_000;
  // 100 days left of 365: the fourth month from the end has begun (100 / (365 / 12) = 3.3).
  assert.equal(line.description, 'Upgrade to Catalog plan, 4 of 12 months');
  assert.equal(Number(line.grossPaise), Math.floor((full * 4) / 12));
  assert.equal(Number(line.discountPaise), share(Math.floor((full * 4) / 12), 3000));

  const monthly = await w.business({ state: '29' });
  await monthly.subscribe('t1');
  await periodLeft(w, monthly, { gone: '20 days', left: '10 days' });
  assert.equal((await monthly.change('t2')).status, 200);
  const [mBill] = (await monthly.bills()).filter((b) => b.kind === 'plan');
  assert.equal(mBill.lines[0].description, 'Upgrade to Catalog plan, rest of this month');
  assert.equal(Number(mBill.lines[0].grossPaise), 149_900 - 49_900, 'a month begun is the whole month');
});

test('the catalog marks the current plan, prices each cycle, and keeps packs from Free unless Bhava allows it', async (t) => {
  const w = await openBilling(t);
  const shop = await w.business({ state: '29', plan: 'free' });
  let catalog = (await shop.api('GET', '/billing/catalog')).json;
  assert.deepEqual(catalog.plans.filter((p) => p.current).map((p) => p.code), ['free']);
  const t1 = catalog.plans.find((p) => p.code === 't1');
  assert.deepEqual([t1.monthlyPaise, t1.yearlyPaise, t1.rank > 0], [49_900, 499_000, true]);
  assert.equal(catalog.taxRateBp, 1800);
  const pack = () => catalog.addons.find((a) => a.code === 'dm_pack');
  assert.deepEqual([pack().available, pack().unavailable], [false, 'needs_plan']);
  await w.sql('UPDATE billing_settings SET free_can_buy_packs = true');
  await w.sql(`UPDATE addons SET min_plan = 'free' WHERE code = 'dm_pack'`);
  catalog = (await shop.api('GET', '/billing/catalog')).json;
  assert.deepEqual([pack().available, pack().unavailable], [true, null], 'Free may buy packs when Bhava allows it');
  await w.sql('UPDATE billing_settings SET free_can_buy_packs = false');
  catalog = (await shop.api('GET', '/billing/catalog')).json;
  assert.deepEqual([pack().available, pack().unavailable], [false, 'needs_plan'], 'and not when it does not, whatever the add-on\'s own minimum');
  const res = await shop.api('POST', '/billing/items', item('dm_pack'));
  assert.notEqual(res.status, 201, 'and the purchase is refused too');
});
