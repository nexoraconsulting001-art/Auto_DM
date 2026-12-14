// The quiet fair-use cap (2026-12-14): a Free business can hold at most billing_settings.free_product_cap products (1,000 by
// default); Automation (t1) and up are never capped. Held by the database (trigger products_within_free_cap) so two creates
// at once cannot both take the last place, and answered as 403 plan.limit_reached with the decided words on every way a
// product is made: the catalog form, a link saved from its draft, pasted links, a CSV and a Shopify store.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { csvText, fillStore, openWorld, STORE } from '../../p3/catalog/support.js';

const MESSAGE = (n) => `You've reached the free plan's fair-use limit of ${n} products. Move up a plan for more.`;
const setCap = (shop, cap) => shop.sql('UPDATE billing_settings SET free_product_cap = $1', [cap]);
const seed = (shop, n) => shop.sql(
  `INSERT INTO products (tenant_id, name, slug, price_paise) SELECT $1, 'Seed ' || g, 'seed-' || g, 1000 FROM generate_series(1, $2::int) g`,
  [shop.tenantId, n],
);
const count = async (shop) => (await shop.sql('SELECT count(*)::int AS n FROM products WHERE tenant_id = $1', [shop.tenantId]))[0].n;
const create = (shop, name = 'New thing') => shop.call('/products', { method: 'POST', body: { name, pricePaise: 5000 } });

test('the cap is a setting, 1,000 by default, on the billing settings', async (t) => {
  const world = await openWorld(t);
  const shop = await world.addShop({ plan: 'free' });
  assert.equal((await shop.sql('SELECT free_product_cap FROM billing_settings'))[0].free_product_cap, 1000);
});

test('a Free business at its cap is refused a new product with the decided words, and the count does not move', async (t) => {
  const world = await openWorld(t);
  const shop = await world.addShop({ plan: 'free' });
  await setCap(shop, 3);
  await seed(shop, 2);
  assert.equal((await create(shop, 'Third')).status, 201, 'room for one more');
  const res = await create(shop, 'Fourth');
  assert.equal(res.status, 403);
  const body = res.json();
  assert.equal(body.code, 'plan.limit_reached');
  assert.equal(body.error, MESSAGE(3));
  assert.equal(body.feature, 'catalog.products');
  assert.equal(await count(shop), 3);
});

test('the message carries the number from the setting, with a thousands comma', async (t) => {
  const world = await openWorld(t);
  const shop = await world.addShop({ plan: 'free' });
  await seed(shop, 1000);
  const res = await create(shop);
  assert.equal(res.status, 403);
  assert.equal(res.json().error, "You've reached the free plan's fair-use limit of 1,000 products. Move up a plan for more.");
  await setCap(shop, 2000);
  assert.equal((await create(shop)).status, 201, 'changing the setting is respected at once');
  await setCap(shop, 1001);
  assert.equal((await create(shop)).status, 403);
  assert.equal((await create(shop)).json().error, MESSAGE('1,001'));
});

test('archived products count, and deleting one makes room', async (t) => {
  const world = await openWorld(t);
  const shop = await world.addShop({ plan: 'free' });
  await setCap(shop, 2);
  await seed(shop, 2);
  await shop.sql('UPDATE products SET active = false WHERE tenant_id = $1', [shop.tenantId]);
  assert.equal((await create(shop)).status, 403, 'archived products still count');
  const [{ id }] = await shop.sql('SELECT id FROM products WHERE tenant_id = $1 LIMIT 1', [shop.tenantId]);
  assert.equal((await shop.call(`/products/${id}`, { method: 'DELETE' })).status, 204);
  assert.equal((await create(shop)).status, 201);
});

test('Automation (t1) and up are not capped', async (t) => {
  const world = await openWorld(t);
  await setCap(await world.addShop({ plan: 'free' }), 2);
  for (const plan of ['t1', 't2', 't3']) {
    const shop = await world.addShop({ plan });
    await seed(shop, 3);
    assert.equal((await create(shop)).status, 201, plan);
    assert.equal(await count(shop), 4, plan);
  }
});

test('the cap counts one business only', async (t) => {
  const world = await openWorld(t);
  const a = await world.addShop({ plan: 'free' });
  const b = await world.addShop({ plan: 'free' });
  await setCap(a, 2);
  await seed(a, 2);
  assert.equal((await create(a)).status, 403);
  assert.equal((await create(b)).status, 201);
});

test('two creates at the last place: only one is granted', async (t) => {
  const world = await openWorld(t);
  const shop = await world.addShop({ plan: 'free' });
  await setCap(shop, 5);
  await seed(shop, 4);
  const results = await Promise.all(Array.from({ length: 6 }, (_, i) => create(shop, `Race ${i}`)));
  assert.deepEqual(results.map((r) => r.status).sort(), [201, 403, 403, 403, 403, 403]);
  assert.equal(await count(shop), 5);
  assert.ok(results.filter((r) => r.status === 403).every((r) => r.json().error === MESSAGE(5)));
});

test('a link saved from its draft is refused at the cap', async (t) => {
  const world = await openWorld(t);
  const shop = await world.addShop({ plan: 'free' });
  await fillStore(world.shopify, 3);
  const feed = await (await fetch(`${world.shopify.url}/products.json`)).json();
  const result = await shop.post('/imports/link', { url: `https://${STORE}/products/${feed.products[0].handle}` }, 200);
  assert.equal(result.status, 'draft');
  await setCap(shop, 2);
  await seed(shop, 2);
  const res = await shop.call(`/import-items/${result.itemId}/save`, { method: 'POST', body: { name: result.draft.name, pricePaise: result.draft.pricePaise ?? 10000 } });
  assert.equal(res.status, 403);
  assert.equal(res.json().code, 'plan.limit_reached');
  assert.equal(res.json().error, MESSAGE(2));
  assert.equal(await count(shop), 2);
  await setCap(shop, 3);
  assert.equal((await shop.call(`/import-items/${result.itemId}/save`, { method: 'POST', body: { name: result.draft.name, pricePaise: result.draft.pricePaise ?? 10000 } })).status, 201);
});

test('a CSV imports up to the cap and reports the rest as skipped with the message', async (t) => {
  const world = await openWorld(t);
  const shop = await world.addShop({ plan: 'free' });
  await setCap(shop, 4);
  await seed(shop, 1);
  const rows = Array.from({ length: 6 }, (_, i) => [`Csv ${i + 1}`, `https://x.example/p/${i + 1}`, '100']);
  const up = await shop.uploadCsv(csvText([['title', 'url', 'price'], ...rows]));
  assert.equal(up.status, 202);
  await world.runJobs();
  const job = await shop.job(up.body.id);
  assert.deepEqual([job.status, job.created, job.refused], ['done', 3, 3]);
  assert.equal(await count(shop), 4);
  const skipped = (await shop.items(job.id)).filter((i) => i.status === 'refused');
  assert.deepEqual(skipped.map((i) => i.line), [5, 6, 7]);
  assert.ok(skipped.every((i) => i.reason === 'product_cap' && i.message === MESSAGE(4)));
});

test('pasted links stop at the cap as well', async (t) => {
  const world = await openWorld(t);
  const shop = await world.addShop({ plan: 'free' });
  await setCap(shop, 2);
  await seed(shop, 1);
  const SHOP = 'https://shop.example/products';
  const job = await shop.importAndRun('/imports/bulk', { urls: [`${SHOP}/brass-planter`, `${SHOP}/terracotta-pot`, `${SHOP}/macrame`] });
  assert.deepEqual([job.created, job.refused], [1, 2]);
  assert.equal(await count(shop), 2);
});

test('a Shopify store imports up to the cap and reports the rest as skipped', async (t) => {
  const world = await openWorld(t);
  const shop = await world.addShop({ plan: 'free' });
  await fillStore(world.shopify, 5);
  await setCap(shop, 3);
  const job = await shop.importAndRun('/imports/shopify', { storeUrl: STORE });
  assert.deepEqual([job.status, job.created, job.refused], ['done', 3, 2]);
  assert.equal(await count(shop), 3);
  const skipped = (await shop.items(job.id, 'status=refused'));
  assert.ok(skipped.every((i) => i.reason === 'product_cap' && i.message === MESSAGE(3)));
});

test('a Shopify import into a t1 business is not capped', async (t) => {
  const world = await openWorld(t);
  const shop = await world.addShop({ plan: 't1' });
  await fillStore(world.shopify, 5);
  await setCap(shop, 3);
  const job = await shop.importAndRun('/imports/shopify', { storeUrl: STORE });
  assert.deepEqual([job.created, job.refused], [5, 0]);
});
