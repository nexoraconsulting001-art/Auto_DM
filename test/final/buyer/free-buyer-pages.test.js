// BUYER-PAGES-2026-12-14: what buyers see on Free and Automation (t1), driven by plan features and never by plan names.
//   - The creator / link-in-bio page (creator_page, every plan) shows the business's products as cards in its look, with the
//     owner's name; Free and t1 carry the "Made with Bhava" badge (BRANDING-BY-PLAN-2026-12-15, migration 1096). Nothing here is gated on link_in_bio, which Free and t1 now have.
//   - A reel's DM link opens its page listing that reel's products, up to the plan's reel.products (3 Free, 5 t1, 20 t2+).
//   - Without `product_page` (migration 1080, Catalog and up) a product opens its own web link; one with no link shows no
//     button, and the in-Bhava product page is never offered (404 or a redirect to a page that is not a product page).
//   - Catalog keeps everything as it was.
//   - The owner console offers "See what buyers see" on Free and t1, and asks for the product's web link where it is missing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { addProduct, cards, decode, open, setPlan, shop } from '../../p3/pages/support.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (file) => fs.readFileSync(path.join(repoRoot, file), 'utf8');
const MARK = /Made with Bhava/;

const featuresOf = async (app, plan) => (await app.db.platform.query('SELECT feature FROM plan_features WHERE plan_code = $1', [plan])).map((r) => r.feature);

/** A reel page with `n` products: the first `withUrl` open the seller's site, the rest have no web link. Made on t2, which links up to 20. */
async function reelPage(s, { n, withUrl = n, mediaId = '17900000000000501', headline = 'Festive edit' }) {
  await setPlan(s.app, s.tenant, 't2');
  const products = [];
  for (let i = 0; i < n; i++) {
    products.push(await addProduct(s.app, s.repos, s.tenant, { name: `Piece ${i + 1}`, price: String(500 + i), externalUrl: i < withUrl ? `https://seller.example/piece-${i + 1}` : '' }));
  }
  const made = await s.api('POST', '/pages', { kind: 'reel', mediaId, headline, productIds: products.map((p) => p.id) });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  return { products, slug: made.body.slug ?? made.body.url.split('/r/')[1] };
}

async function creatorPage(s, slug = 'mystore') {
  const saved = await s.api('PATCH', '/creator-page', { slug, enabled: true });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  return slug;
}

/** A product page is not what answered: a 404, or a redirect somewhere that is not /p/ or /r/<slug>/p/. */
function noProductPage(res, what) {
  if (res.status === 404) return;
  assert.ok([301, 302, 303, 307].includes(res.status), `${what}: expected 404 or a redirect, got ${res.status}`);
  assert.doesNotMatch(res.headers.location ?? '', /\/p\//, `${what}: redirected to a product page`);
}

test('plan data: Free and t1 have the link-in-bio page and not the in-Bhava product page; Catalog and up have both', async (t) => {
  const s = await shop(t);
  for (const plan of ['free', 't1']) {
    const f = await featuresOf(s.app, plan);
    assert.ok(f.includes('link_in_bio'), `link_in_bio on ${plan}`);
    assert.ok(f.includes('creator_page'), `creator_page on ${plan}`);
    assert.equal(f.includes('product_page'), false, `product_page is not on ${plan}`);
    for (const t2Only of ['shop_page', 'landing_pages', 'lead_form']) assert.equal(f.includes(t2Only), false, `${t2Only} stays off ${plan}`);
  }
  for (const plan of ['t2', 't3', 't4', 't5']) assert.ok((await featuresOf(s.app, plan)).includes('product_page'), `product_page on ${plan}`);
});

test('Free creator page at /<slug>: product cards in its look with the owner name, the badge, links out, and no button without a link', async (t) => {
  const s = await shop(t);
  await reelPage(s, { n: 3, withUrl: 2 });
  const slug = await creatorPage(s);
  await setPlan(s.app, s.tenant, 'free');

  const page = await open(s.app, `/${slug}`);
  assert.equal(page.status, 200);
  assert.match(page.text, MARK, 'Free keeps the badge');
  assert.match(page.text, /<h1 id="creator-name">My store<\/h1>/, 'the owner name');
  assert.match(page.text, /--/, 'drawn in the business look (theme variables)');
  const shown = cards(page.text);
  assert.deepEqual(shown.map((c) => c.name).sort(), ['Piece 1', 'Piece 2', 'Piece 3']);
  for (const card of shown.filter((c) => c.name !== 'Piece 3')) assert.equal(new URL(card.href).host, 'seller.example', `${card.name} opens the seller's site`);
  assert.equal(shown.find((c) => c.name === 'Piece 3').href, '', 'no web link: no button at all');
  assert.doesNotMatch(page.text, /href="\/p\//, 'never a link to the in-Bhava product page');

  // Automation: the same cards, and the badge too (the owner's decision, BRANDING-BY-PLAN-2026-12-15); Catalog carries none.
  await setPlan(s.app, s.tenant, 't1');
  const t1 = await open(s.app, `/${slug}`);
  assert.equal(t1.status, 200);
  assert.match(t1.text, MARK);
  await setPlan(s.app, s.tenant, 't2');
  assert.doesNotMatch((await open(s.app, `/${slug}`)).text, MARK, 'Catalog has no badge');
  await setPlan(s.app, s.tenant, 't1');
  assert.equal(cards(t1.text).length, 3);
});

test('a reel page lists that reel\'s products up to the plan: 3 on Free, 5 on t1, all on Catalog', async (t) => {
  const s = await shop(t);
  const { slug } = await reelPage(s, { n: 6 });
  for (const [plan, count] of [['free', 3], ['t1', 5], ['t2', 6]]) {
    await setPlan(s.app, s.tenant, plan);
    const page = await open(s.app, `/r/${slug}`);
    assert.equal(page.status, 200, plan);
    assert.equal(cards(page.text).length, count, `${plan} shows ${count}`);
  }
});

test('Free and t1: a tap opens the product\'s own link; without a link there is no button and no in-Bhava product page', async (t) => {
  const s = await shop(t);
  const { slug, products } = await reelPage(s, { n: 2, withUrl: 1 });
  for (const plan of ['free', 't1']) {
    await setPlan(s.app, s.tenant, plan);
    const page = await open(s.app, `/r/${slug}`);
    const [linked, bare] = cards(page.text);
    const url = new URL(linked.href);
    assert.equal(`${url.host}${url.pathname}`, 'seller.example/piece-1', `${plan}: the tap is the seller's own page`);
    assert.equal(bare.name, 'Piece 2');
    assert.equal(bare.href, '', `${plan}: no button for a product with no link`);
    assert.doesNotMatch(page.text, /View product/, plan);
    assert.equal(page.text.includes(`/r/${slug}/p/`), false, `${plan}: no link to the product page`);
    assert.equal(bare.wa, '', `${plan}: no WhatsApp order button while WhatsApp is off`);
    noProductPage(await open(s.app, `/r/${slug}/p/${products[1].slug}`), `${plan} /r/…/p/`);
    noProductPage(await open(s.app, `/p/${products[1].slug}`), `${plan} /p/`);
  }
});

test('Free and t1: the store home and the reels feed never link to a product page; a tile opens the product\'s own link or has none; there is no /shop', async (t) => {
  const s = await shop(t);
  const { slug } = await reelPage(s, { n: 2, withUrl: 1 });
  for (const plan of ['free', 't1']) {
    await setPlan(s.app, s.tenant, plan);
    // No shop page below Catalog (shop_page, PAGE-SWEEP-2026-12-14): /shop is the creator page's redirect or the 404, like /p/.
    const noShop = await open(s.app, '/shop');
    assert.ok([302, 404].includes(noShop.status), `${plan} /shop: ${noShop.status}`);
    assert.doesNotMatch(noShop.text, /Piece 1|Piece 2/, `${plan} /shop: no product tiles`);
    for (const path of ['/']) {
      const page = await open(s.app, path);
      assert.equal(page.status, 200, `${plan} ${path}`);
      assert.doesNotMatch(page.text, /href="\/p\//, `${plan} ${path}: no link to /p/`);
      assert.equal(page.text.includes(`/r/${slug}/p/`), false, `${plan} ${path}: no link to a reel's product page`);
      const external = /href="(https:\/\/seller\.example\/piece-1[^"]*)"/.exec(page.text);
      assert.ok(external, `${plan} ${path}: the linked product opens its own page`);
      assert.match(decode(external[1]), /[?&]utm_source=instagram/, `${plan} ${path}: with the usual tags`);
      assert.doesNotMatch(page.text, /<a\b[^>]*>(?:(?!<\/a>)[\s\S])*Piece 2/, `${plan} ${path}: the product with no link is in no anchor`);
      assert.match(page.text, /Piece 2/, `${plan} ${path}: but it is still shown`);
    }
    const feed = await (await fetch(`${s.app.base}/api/reels`)).json();
    const hrefs = feed.reels.flatMap((r) => r.products.map((p) => p.href));
    assert.ok(hrefs.length > 0, `${plan}: the feed lists the reel's products`);
    for (const href of hrefs) assert.ok(href === '' || href.startsWith('https://seller.example/'), `${plan} /api/reels: ${href}`);
    assert.doesNotMatch(read('public/reels.js'), /href="\/r\/\$\{esc\(r\.slug\)\}\/p\//, 'the feed script takes the server\'s link');
  }
  // Catalog keeps its product pages on the same screens.
  await setPlan(s.app, s.tenant, 't2');
  assert.match((await open(s.app, '/shop')).text, /href="\/p\/piece-2"/);
});

test('Catalog is unchanged: the in-Bhava product page, its View product button, and the reel page in full', async (t) => {
  const s = await shop(t);
  const { slug, products } = await reelPage(s, { n: 2, withUrl: 1 });
  await setPlan(s.app, s.tenant, 't2');
  const page = await open(s.app, `/r/${slug}`);
  const [linked, bare] = cards(page.text);
  assert.equal(new URL(linked.href).host, 'seller.example');
  assert.equal(bare.href, `/r/${slug}/p/${products[1].slug}`);
  assert.match(page.text, /View product/);
  assert.equal((await open(s.app, `/r/${slug}/p/${products[1].slug}`)).status, 200);
  assert.equal((await open(s.app, `/p/${products[1].slug}`)).status, 200);
});

test('owner console: "See what buyers see" for Free and t1 owners, and "Add your product\'s web link" where the plan needs it', async () => {
  const { buyerPreview, needsWebLink } = await import('../../../console/src/features/catalog/buyer-view.js');
  const plan = (code, on) => ({ plan: code, features: Object.fromEntries(['landing_pages', 'product_page', 'shop_page'].map((f) => [f, { on: on.includes(f), limit: null }])) });
  const FREE = plan('free', []);
  const T1 = plan('t1', []);
  const T2 = plan('t2', ['landing_pages', 'product_page', 'shop_page']);
  const creator = { enabled: true, url: 'https://mine.shops.example/mystore' };
  const reels = [{ active: false, storeUrl: 'https://mine.shops.example/r/old?src=dm' }, { active: true, storeUrl: 'https://mine.shops.example/r/festive?src=dm' }];

  for (const p of [FREE, T1]) {
    assert.equal(buyerPreview(p, { creator, reels }).href, 'https://mine.shops.example/mystore', 'the creator page first');
    const reel = buyerPreview(p, { creator: { enabled: false, url: '' }, reels });
    assert.equal(reel.href, 'https://mine.shops.example/r/festive?preview=1', 'else a live reel page, not counted as a visit');
    assert.equal(buyerPreview(p, { creator: null, reels: [] }), null, 'nothing to show yet');
    assert.equal(needsWebLink(p, { externalUrl: '' }), true);
    assert.equal(needsWebLink(p, { externalUrl: 'https://seller.example/a' }), false);
  }
  assert.equal(buyerPreview(T2, { creator, reels }), null, 'Catalog has its own pages');
  assert.equal(needsWebLink(T2, { externalUrl: '' }), false);
  assert.equal(needsWebLink(undefined, { externalUrl: '' }), false, 'still loading: no prompt');

  const catalog = read('console/src/features/catalog/CatalogPage.jsx');
  assert.match(catalog, /See what buyers see/);
  assert.match(catalog, /target="_blank"/);
  assert.match(catalog, /needsWebLink/);
  assert.match(read('console/src/features/catalog/ProductForm.jsx'), /Add your product’s web link/);
});
