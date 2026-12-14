// PROVISIONAL (R9-BILL decision 1, 2026-12-04, user to confirm): something bought partway through a paid period is charged
// only for the days left of it. billing_settings.proration defaults to 'daily' (migration 1036) for add-ons, services and plan
// upgrades; a pack keeps whole months (its units are a month's), and 'none' (a month begun is a month) can still be chosen.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { item, openBilling } from '../../p7/billing/support.js';

const periodLeft = (w, shop, { gone, left }) => w.sql(
  `UPDATE subscriptions SET current_period_start = now() - $2::interval, current_period_end = now() + $3::interval WHERE tenant_id = $1`,
  [shop.tenant.id, gone, left],
);

test('R9-BILL 1: the default proration is daily', async (t) => {
  const w = await openBilling(t);
  await w.offer({ addons: ['whatsapp', 'reel_management'] }); // not offered since 1053; this file is about billing them, not offering them
  assert.equal((await w.one('SELECT proration FROM billing_settings')).proration, 'daily');
});

test('R9-BILL 1: a service bought with 10 of 30 days left is charged for 10 days', async (t) => {
  const w = await openBilling(t);
  await w.offer({ addons: ['whatsapp', 'reel_management'] }); // not offered since 1053; this file is about billing them, not offering them
  const shop = await w.business({ state: '29' });
  await shop.subscribe('t1');
  await periodLeft(w, shop, { gone: '20 days', left: '10 days' });
  const res = await shop.api('POST', '/billing/items', item('reel_management'));
  assert.equal(res.status, 201, res.text);
  const [bill] = await shop.bills();
  assert.equal(Number(bill.lines[0].grossPaise), Math.floor((300000 * 10) / 30), JSON.stringify(bill.lines[0]));
  assert.match(bill.lines[0].description, /10 of 30 days/);
  assert.equal(Number(bill.amount_paise), Number(bill.lines[0].totalPaise), 'the bill is its one line with GST');
});

test('R9-BILL 1: a monthly add-on on a yearly plan with 100 days left is charged for 100 of 365 days', async (t) => {
  const w = await openBilling(t);
  await w.offer({ addons: ['whatsapp', 'reel_management'] }); // not offered since 1053; this file is about billing them, not offering them
  const shop = await w.business({ state: '29' });
  await shop.subscribe('t1', 'yearly');
  await periodLeft(w, shop, { gone: '265 days', left: '100 days' });
  const res = await shop.api('POST', '/billing/items', item('whatsapp'));
  assert.equal(res.status, 201, res.text);
  const [bill] = await shop.bills();
  assert.equal(Number(bill.lines[0].grossPaise), Math.floor((99900 * 12 * 100) / 365), JSON.stringify(bill.lines[0]));
  assert.match(bill.lines[0].description, /100 of 365 days/);
});

test('R9-BILL 1: a DM pack still costs a whole month (its units are a month’s)', async (t) => {
  const w = await openBilling(t);
  await w.offer({ addons: ['whatsapp', 'reel_management'] }); // not offered since 1053; this file is about billing them, not offering them
  const shop = await w.business({ state: '29' });
  await shop.subscribe('t1');
  await periodLeft(w, shop, { gone: '20 days', left: '10 days' });
  const res = await shop.api('POST', '/billing/items', item('dm_pack'));
  assert.equal(res.status, 201, res.text);
  const [bill] = await shop.bills();
  assert.equal(Number(bill.lines[0].grossPaise), 29900, JSON.stringify(bill.lines[0]));
});

test('R9-BILL 1: a plan upgrade with 10 of 30 days left is charged the difference for 10 days, by default', async (t) => {
  const w = await openBilling(t);
  await w.offer({ addons: ['whatsapp', 'reel_management'] }); // not offered since 1053; this file is about billing them, not offering them
  const shop = await w.business({ state: '29' });
  await shop.subscribe('t1');
  await periodLeft(w, shop, { gone: '20 days', left: '10 days' });
  const up = await shop.change('t2');
  assert.equal(up.status, 200, up.text);
  const [bill] = (await shop.bills()).filter((b) => b.kind === 'plan');
  assert.equal(Number(bill.lines[0].grossPaise), Math.floor(((149900 - 49900) * 10) / 30), JSON.stringify(bill.lines[0]));
  assert.match(bill.lines[0].description, /10 of 30 days/);
});

test('R9-BILL 1: with proration none chosen, the same service is charged for the month begun', async (t) => {
  const w = await openBilling(t);
  await w.offer({ addons: ['whatsapp', 'reel_management'] }); // not offered since 1053; this file is about billing them, not offering them
  await w.sql(`UPDATE billing_settings SET proration = 'none'`);
  const shop = await w.business({ state: '29' });
  await shop.subscribe('t1');
  await periodLeft(w, shop, { gone: '20 days', left: '10 days' });
  const res = await shop.api('POST', '/billing/items', item('reel_management'));
  assert.equal(res.status, 201, res.text);
  const [bill] = await shop.bills();
  assert.equal(Number(bill.lines[0].grossPaise), 300000, JSON.stringify(bill.lines[0]));
});
