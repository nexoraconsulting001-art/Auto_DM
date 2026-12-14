// The plan limits of the approved pricing (2026-12-14, migration 1053): Free 3 automations, 3 products a page, 500 DMs and the
// catalog; Automation (t1) 10, 5, 10,000 and the catalog; Catalog (t2) no automation limit, 20, 25,000; Store (t3) 50,000 DMs.
// The owner's billing catalog offers Free to Store, extra DMs and an extra team member only: no app plans (t4, t5), no other
// add-on and no done-for-you setup fee. A business already on t4 keeps its features and still sees its own plan. A move down
// pauses the newest automations above the new plan's limit, and a move back up resumes them (migration 740).
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { productHref } from '../../../src/modules/pages/view.js';
import { api, automationBody, world } from '../../p7/signup-plans/support.js';

let w;
let token;
before(async () => {
  w = await world();
  token = await w.ownerToken();
});
after(() => w?.close());

const onPlan = (plan) => w.changePlan(w.tenant.id, plan);
const features = async () => (await api(w, token, 'GET', '/billing/features')).json;
const catalog = async () => {
  const res = await api(w, token, 'GET', '/billing/catalog');
  assert.equal(res.status, 200, res.text);
  return res.json;
};
const states = async () => (await w.sql('SELECT id, state, paused_reason FROM automations WHERE tenant_id = $1 ORDER BY id', [w.tenant.id]));
const running = async () => (await states()).filter((a) => ['live', 'test'].includes(a.state)).length;
const isPlanRefusal = (res) => res.status === 403 && /^plan\./.test(String(res.json?.code ?? ''));

const LIMITS = {
  free: { automations: 3, 'reel.products': 3, 'dms.monthly': 500 },
  t1: { automations: 10, 'reel.products': 5, 'dms.monthly': 10000 },
  t2: { automations: null, 'reel.products': 20, 'dms.monthly': 25000 },
  t3: { automations: null, 'reel.products': 20, 'dms.monthly': 50000 },
};

test('each offered plan has the approved limits, and Free and t1 have the catalog with no product limit', async () => {
  for (const [plan, limits] of Object.entries(LIMITS)) {
    await onPlan(plan);
    const { plan: on, features: f } = await features();
    assert.equal(on, plan);
    for (const [feature, limit] of Object.entries(limits)) assert.deepEqual(f[feature], { on: true, limit }, `${feature} on ${plan}`);
    assert.deepEqual(f.catalog, { on: true, limit: null }, `catalog on ${plan}, unlimited products`);
    assert.deepEqual(f['catalog.import'], { on: true, limit: null }, `catalog.import on ${plan}`);
  }
  // What stays Catalog and up: the shop page, landing pages, the in-Bhava product page and the lead form are not on Free or
  // t1. The link-in-bio page is (migration 1080, BUYER-PAGES-2026-12-14): it is the creator page, which every plan has.
  for (const plan of ['free', 't1']) {
    const rows = (await w.sql('SELECT feature FROM plan_features WHERE plan_code = $1', [plan])).map((r) => r.feature);
    for (const t2Only of ['shop_page', 'landing_pages', 'product_page', 'lead_form', 'report.monthly']) assert.equal(rows.includes(t2Only), false, `${t2Only} is not on ${plan}`);
    assert.equal(rows.includes('link_in_bio'), true, `link_in_bio is on ${plan}`);
  }
  // Prices are unchanged.
  const prices = Object.fromEntries((await w.sql(`SELECT plan_code, amount_paise FROM plan_prices WHERE cycle = 'monthly'`)).map((r) => [r.plan_code, Number(r.amount_paise)]));
  assert.deepEqual(prices, { free: 0, t1: 49900, t2: 149900, t3: 399900, t4: 699800, t5: 999700 });
});

test('the catalog routes are open on Free and t1: adding a product, uploading a picture, importing from a link', async () => {
  for (const plan of ['free', 't1']) {
    await onPlan(plan);
    const made = await api(w, token, 'POST', '/products', { name: `Kurta ${plan}`, pricePaise: 99900, externalUrl: `https://seller.example/kurta-${plan}` });
    assert.equal(made.status, 201, `${plan}: ${made.text}`);
    // media.upload with no file: refused for the missing file, never for the plan.
    const upload = await api(w, token, 'POST', '/media', {});
    assert.equal(isPlanRefusal(upload), false, `${plan} media.upload: ${upload.text}`);
    // The router checks the plan before the body (api-v1 checkPlan), so a bad link answers 400 only once the plan allows it.
    const imported = await api(w, token, 'POST', '/imports/link', { url: 'not a link' });
    assert.deepEqual([imported.status, imported.json?.code], [400, 'validation_failed'], `${plan} imports.link: ${imported.text}`);
  }
});

test('on Free a product with its own link opens that link, not a page of ours', () => {
  const page = { slug: 'reel-1', channel: 'instagram', ig_media_id: '17900000000000001' };
  const href = productHref({ external_url: 'https://seller.example/kurta', slug: 'kurta' }, page);
  assert.match(href, /^https:\/\/seller\.example\/kurta(\?|$)/);
  assert.equal(href.includes('/r/'), false);
});

test('the billing catalog offers Free to Store, extra DMs and an extra team member; no app plan, other add-on or setup fee', async () => {
  await onPlan('t2');
  const c = await catalog();
  assert.deepEqual(c.plans.map((p) => p.code), ['free', 't1', 't2', 't3']);
  assert.deepEqual(c.plans.map((p) => p.includedDms), [500, 10000, 25000, 50000]);
  assert.deepEqual(c.addons.map((a) => a.code).sort(), ['dm_pack', 'extra_seat']);
  assert.equal(c.addons.some((a) => a.kind === 'setup' || a.kind === 'service'), false);
  // Nothing was deleted: the rows other data points at are all still there.
  assert.equal((await w.sql(`SELECT count(*)::int AS n FROM plans WHERE code IN ('t4', 't5')`))[0].n, 2);
  assert.equal((await w.sql(`SELECT count(*)::int AS n FROM addons WHERE kind = 'setup'`))[0].n, 5);
  assert.deepEqual((await w.sql('SELECT code FROM plans WHERE NOT offered ORDER BY rank')).map((r) => r.code), ['t4', 't5']);
});

test('a business on t4 keeps its features and sees its own plan in the catalog, and nothing else hidden', async () => {
  await onPlan('t4');
  const { plan, features: f } = await features();
  assert.equal(plan, 't4');
  for (const feature of ['app.android', 'loyalty', 'store.checkout', 'catalog']) assert.equal(f[feature]?.on, true, feature);
  assert.deepEqual(f['dms.monthly'], { on: true, limit: 50000 });
  assert.deepEqual(f.automations, { on: true, limit: null });
  const c = await catalog();
  assert.deepEqual(c.plans.map((p) => [p.code, p.current]), [['free', false], ['t1', false], ['t2', false], ['t3', false], ['t4', true]]);
  assert.deepEqual(c.addons.map((a) => a.code).sort(), ['dm_pack', 'extra_seat']);
});

test('moving down pauses the newest automations above the new limit (t2 to t1 to Free), and moving back up resumes them', async () => {
  await onPlan('t2');
  for (let n = 1; n <= 12; n++) {
    const made = await api(w, token, 'POST', '/automations', automationBody(100 + n));
    assert.equal(made.status, 201, JSON.stringify(made.json));
    assert.equal((await api(w, token, 'POST', `/automations/${made.json.id}/state`, { state: 'live' })).status, 200, `t2 has no automation limit (${n})`);
  }
  assert.equal(await running(), 12);

  await w.changePlan(w.tenant.id, 't1', { source: 'billing', actor: 'billing' });
  let now = await states();
  assert.equal(now.length, 12, 'no automation is removed');
  assert.deepEqual(now.map((a) => a.state), [...Array(10).fill('live'), 'paused', 'paused'], 't1 keeps the oldest 10');
  assert.deepEqual(now.slice(10).map((a) => a.paused_reason), ['plan.limit', 'plan.limit']);

  await w.changePlan(w.tenant.id, 'free', { source: 'billing', actor: 'billing' });
  now = await states();
  assert.deepEqual(now.map((a) => a.state), [...Array(3).fill('live'), ...Array(9).fill('paused')], 'Free keeps the oldest 3');
  const [moved] = await w.sql(`SELECT details FROM audit_log WHERE tenant_id = $1 AND action = 'plan.changed' ORDER BY id DESC LIMIT 1`, [w.tenant.id]);
  assert.deepEqual([moved.details.from, moved.details.to, moved.details.paused], ['t1', 'free', 7]);

  // At the limit, a fourth is refused on Free with the plan that has more: t1.
  const fourth = await api(w, token, 'POST', `/automations/${now[3].id}/state`, { state: 'live' });
  assert.deepEqual([fourth.status, fourth.json.code, fourth.json.limit, fourth.json.plan], [403, 'plan.limit_reached', 3, 't1']);

  await w.changePlan(w.tenant.id, 't1', { source: 'owner', actor: 'user:1' });
  assert.equal(await running(), 10, 'back on t1: 10 run again');
  await w.changePlan(w.tenant.id, 't2', { source: 'owner', actor: 'user:1' });
  assert.equal(await running(), 12, 'back on t2: all of them');
});
