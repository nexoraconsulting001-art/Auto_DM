// PAGE-SWEEP-2026-12-14: /shop answered 200 with a "Shop | <business>" page on Free and Automation (t1), whose plans have no shop
// page (`shop_page`, Catalog and up, migration 004; the creator page is their shop, src/modules/creator/pages.js). Root cause: the
// Phase 0 store routes (src/modules/storefront/legacy.js) gated /p/<product> on `product_page` (migration 1080) and left /shop and
// the category pages, which are the shop page, ungated. Now they follow `shop_page` the way /p/ follows `product_page`: a 302 to
// the business's live creator page, else the store's own 404. Catalog and up keep the shop.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addProduct, open, setPlan, shop } from '../../p3/pages/support.js';

async function creatorPage(s, slug = 'mystore') {
  const saved = await s.api('PATCH', '/creator-page', { slug, enabled: true });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  return slug;
}

test('Free and t1: /shop and a category page send the buyer to the creator page, as /p/ does', async (t) => {
  const s = await shop(t);
  await addProduct(s.app, s.repos, s.tenant, { name: 'Clay mug', price: '399' });
  const category = await s.repos.categories.save(null, { name: 'Kitchen', visible: true, position: 1 });
  const slug = await creatorPage(s);
  for (const plan of ['free', 't1']) {
    await setPlan(s.app, s.tenant, plan);
    for (const path of ['/shop', '/shop?sort=discount', `/c/${category.slug}`]) {
      const res = await open(s.app, path);
      assert.equal(res.status, 302, `${plan} ${path}: ${res.status} ${res.text.slice(0, 120)}`);
      assert.equal(res.headers.location, `/${slug}`, `${plan} ${path}`);
    }
    const product = await open(s.app, '/p/clay-mug');
    assert.equal(product.headers.location, `/${slug}`, `${plan}: /p/ goes to the same place`);
  }
});

test('Free without a live creator page: /shop is the store\'s own 404, never a shop page', async (t) => {
  const s = await shop(t);
  await addProduct(s.app, s.repos, s.tenant, { name: 'Clay mug', price: '399' });
  await setPlan(s.app, s.tenant, 'free');
  const res = await open(s.app, '/shop');
  assert.equal(res.status, 404);
  assert.doesNotMatch(res.text, /<title>Shop/);
  assert.doesNotMatch(res.text, /Clay mug/);
});

test('Catalog and up keep /shop and the category pages', async (t) => {
  const s = await shop(t);
  await addProduct(s.app, s.repos, s.tenant, { name: 'Clay mug', price: '399' });
  const category = await s.repos.categories.save(null, { name: 'Kitchen', visible: true, position: 1 });
  await creatorPage(s);
  await setPlan(s.app, s.tenant, 't2');
  const page = await open(s.app, '/shop');
  assert.equal(page.status, 200);
  assert.match(page.text, /Clay mug/);
  assert.equal((await open(s.app, `/c/${category.slug}`)).status, 200);
});
