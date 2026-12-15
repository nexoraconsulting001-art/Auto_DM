// BRANDING-BY-PLAN-2026-12-15, the owner's decision: "for the Free all the things get bhava branded. For the Automation tier I
// need bhava branding on the things that are not part of the tier but given as free."
//   - badge.made_with is on Free and Automation (t1), and on no page plan (Catalog t2, Store t3, t4, t5). A tenant_features row
//     still switches it on or off for one business.
//   - Every content page (creator page, reel pages, reel product and product pages, category and shop pages, the store home,
//     the reels feed) of a business with badge.made_with carries the one small "Made with Bhava" badge in its footer, opening
//     the sign-up page with this business's referral code; every page of a business without it carries none.
//   - Utility pages (sign-in, account, orders, cart, checkout, policies, the seller's privacy page, the lead form, About, the
//     offline page, a 404) never carry it: the coordinator's decision of 2026-12-15, so the older specs that those pages name
//     the seller only still hold. They opt out through one list, made-with.js UTILITY_PAGES.
//   - The badge comes from the buyer shells (views/buyer/layout.js buyerPage, views/store.js storeLayout) through one helper
//     (views/buyer/made-with.js), so a new content page can't leave it out. DMs never carry it (test/p0/spec-p0/white-label.test.js).
//   - On the Store's product page a product with its own web link keeps "Add to bag" as the main button and adds a small
//     "View on website" link to that page, with the usual tags.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { addProduct, decode, open, setPlan, shop } from '../../p3/pages/support.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (file) => fs.readFileSync(path.join(repoRoot, file), 'utf8');

const BADGE = /<a class="made-with" href="([^"]+)" rel="noopener">(?:<svg[^>]*>.*?<\/svg>)?Made with Bhava<\/a>/g;
const footerOf = (text) => /<footer\b[\s\S]*?<\/footer>/i.exec(text)?.[0] ?? '';

/** The page's badges' links, decoded. */
const badgesOf = (text) => [...text.matchAll(BADGE)].map((m) => decode(m[1]));

async function referralLinkOf(s) {
  const [row] = await s.app.db.platform.query('SELECT code FROM seller_referral_codes WHERE tenant_id = $1', [s.tenant.id]);
  assert.ok(row?.code, 'the business has a referral code');
  return `https://app.bhava.test/signup?ref=${row.code}`;
}

/** One business with a product that has its own web link and one that hasn't, a reel page with both, a category and a creator page. */
async function world(t) {
  const s = await shop(t, { plan: 't2' });
  const linked = await addProduct(s.app, s.repos, s.tenant, { name: 'Linen kurta', price: '1299', externalUrl: 'https://seller.example/linen-kurta' });
  const bare = await addProduct(s.app, s.repos, s.tenant, { name: 'Clay mug', price: '399' });
  const category = await s.repos.categories.save(null, { name: 'Kitchen', visible: true, position: 1 });
  const made = await s.api('POST', '/pages', { kind: 'reel', mediaId: '17900000000000777', headline: 'Festive edit', productIds: [linked.id, bare.id] });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const reel = made.body.slug ?? made.body.url.split('/r/')[1];
  const saved = await s.api('PATCH', '/creator-page', { slug: 'mystore', enabled: true });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  return { s, linked, bare, category, reel, creator: 'mystore' };
}

/** Each buyer page a plan has, by name. Free and t1 have no product, shop or category page of ours (migration 1080, 6aae145). */
function pagesOf(w, plan) {
  const all = {
    'creator page': `/${w.creator}`,
    'reel page': `/r/${w.reel}`,
    'store home': '/',
    'reels list': '/reels',
    'reel product page': `/r/${w.reel}/p/${w.bare.slug}`,
    'product page': `/p/${w.bare.slug}`,
    'category page': `/c/${w.category.slug}`,
    shop: '/shop',
  };
  const below = ['creator page', 'reel page', 'store home', 'reels list'];
  return Object.entries(all).filter(([name]) => (['free', 't1'].includes(plan) ? below.includes(name) : true));
}

const featuresOf = async (s, plan) => (await s.app.db.platform.query('SELECT feature FROM plan_features WHERE plan_code = $1', [plan])).map((r) => r.feature);

test('plan data: badge.made_with is on Free and Automation (t1) only', async (t) => {
  const { s } = await world(t);
  for (const plan of ['free', 't1']) assert.ok((await featuresOf(s, plan)).includes('badge.made_with'), `badge.made_with on ${plan}`);
  for (const plan of ['t2', 't3', 't4', 't5']) assert.equal((await featuresOf(s, plan)).includes('badge.made_with'), false, `no badge.made_with on ${plan}`);
});

for (const plan of ['free', 't1']) {
  test(`${plan}: every buyer page carries one "Made with Bhava" badge in its footer, opening the referral sign-up link`, async (t) => {
    const w = await world(t);
    await setPlan(w.s.app, w.s.tenant, plan);
    for (const [name, at] of pagesOf(w, plan)) {
      const res = await open(w.s.app, at);
      assert.equal(res.status, 200, `${plan} ${name} ${at}: ${res.status} ${res.headers.location ?? ''}`);
      const links = badgesOf(res.text);
      assert.equal(links.length, 1, `${plan} ${name} ${at}: one badge, found ${links.length}`);
      assert.equal(links[0], await referralLinkOf(w.s), `${plan} ${name}: the referral sign-up link`);
      assert.ok(footerOf(res.text).includes('Made with Bhava') || name === 'reels list', `${plan} ${name}: in the footer`);
    }
    // The pages Free and t1 don't have stay closed (6aae145, migration 1080): /c/ and /shop are never shown.
    for (const at of [`/c/${w.category.slug}`, '/shop']) assert.ok([302, 404].includes((await open(w.s.app, at)).status), `${plan} ${at} stays closed`);
  });
}

for (const plan of ['t2', 't3']) {
  test(`${plan}: no buyer page carries the badge or names the platform in its footer`, async (t) => {
    const w = await world(t);
    await setPlan(w.s.app, w.s.tenant, plan);
    for (const [name, at] of pagesOf(w, plan)) {
      const res = await open(w.s.app, at);
      assert.equal(res.status, 200, `${plan} ${name} ${at}: ${res.status} ${res.headers.location ?? ''}`);
      assert.doesNotMatch(res.text, /Made with Bhava|class="made-with"/, `${plan} ${name} ${at}`);
    }
  });
}

test('utility pages never carry the badge: Free and t1 (the Phase 0 store), and the Store\'s own pages with the badge switched on', async (t) => {
  const w = await world(t);
  const check = async (label, paths) => {
    for (const at of paths) {
      const res = await open(w.s.app, at);
      assert.ok(res.status < 500, `${label} ${at}: ${res.status}`);
      assert.doesNotMatch(res.text, /Made with Bhava|class="made-with/, `${label} ${at} (${res.status})`);
    }
  };
  const SHARED = ['/login', '/signup', '/account', '/about', '/policies/privacy', '/policies/terms', '/privacy', '/lead', '/r/no-such-reel', '/no-such-page/x'];
  for (const plan of ['free', 't1']) {
    await setPlan(w.s.app, w.s.tenant, plan);
    await check(plan, [...SHARED, '/checkout']);
    assert.equal(badgesOf((await open(w.s.app, `/r/${w.reel}`)).text).length, 1, `${plan}: a content page still has it`);
  }
  // The Store's own pages (storefront, cart, checkout, the shopper's pages) on a business with the badge switched on.
  await setPlan(w.s.app, w.s.tenant, 't3');
  await w.s.app.db.platform.query(`INSERT INTO tenant_features (tenant_id, feature, enabled) VALUES ($1, 'badge.made_with', true)`, [w.s.tenant.id]);
  await check('t3 with the badge', [...SHARED, '/cart', '/checkout', '/offline', '/wishlist', '/account/orders', '/account/addresses']);
  for (const at of ['/', '/shop', `/p/${w.bare.slug}`, `/c/${w.category.slug}`, `/r/${w.reel}`]) {
    assert.equal(badgesOf((await open(w.s.app, at)).text).length, 1, `t3 with the badge: content page ${at} has it`);
  }
});

test('a per-business override still decides: switched off on Free removes the badge, switched on for a t2 business shows it', async (t) => {
  const w = await world(t);
  const override = (enabled) => w.s.app.db.platform.query(
    `INSERT INTO tenant_features (tenant_id, feature, enabled) VALUES ($1, 'badge.made_with', $2)
     ON CONFLICT (tenant_id, feature) DO UPDATE SET enabled = EXCLUDED.enabled`, [w.s.tenant.id, enabled],
  );
  await setPlan(w.s.app, w.s.tenant, 'free');
  await override(false);
  assert.equal(badgesOf((await open(w.s.app, `/r/${w.reel}`)).text).length, 0, 'switched off for this business');
  await setPlan(w.s.app, w.s.tenant, 't2');
  await override(true);
  assert.equal(badgesOf((await open(w.s.app, '/shop')).text).length, 1, 'switched on for this business');
});

test('Store (t3) product page: "Add to bag" stays the main button and a small "View on website" opens the product\'s own link', async (t) => {
  const w = await world(t);
  await setPlan(w.s.app, w.s.tenant, 't3');
  for (const at of [`/p/${w.linked.slug}`, `/r/${w.reel}/p/${w.linked.slug}`]) {
    const res = await open(w.s.app, at);
    assert.equal(res.status, 200, at);
    const bag = res.text.indexOf('Add to bag');
    assert.ok(bag > -1, `${at}: Add to bag`);
    const link = /<a\b([^>]*)>View on website<\/a>/.exec(res.text);
    assert.ok(link, `${at}: a View on website link`);
    assert.ok(res.text.indexOf(link[0]) > bag, `${at}: after the main button`);
    const href = decode(/href="([^"]+)"/.exec(link[1])[1]);
    const url = new URL(href);
    assert.equal(`${url.host}${url.pathname}`, 'seller.example/linen-kurta', `${at}: the product's own page`);
    assert.equal(url.searchParams.get('utm_source'), 'instagram', `${at}: with the usual tags`);
    assert.match(link[1], /target="_blank"/);
    assert.match(link[1], /rel="noopener nofollow"/);
    assert.doesNotMatch(link[1], /class="[^"]*\bbtn\b/, `${at}: a quiet link, not a second button`);
  }
  // A product with no web link shows no such link.
  assert.doesNotMatch((await open(w.s.app, `/p/${w.bare.slug}`)).text, /View on website/);
});

test('source: both buyer shells add the badge through the one helper, utility pages opt out through one list, and every page loader is handed the config', async () => {
  const helper = read('src/views/buyer/made-with.js');
  assert.match(helper, /export function madeWithFooter\(/);
  assert.match(helper, /export async function loadMadeWith\(/);
  assert.match(helper, /can\('badge\.made_with'\)/, 'gated on the entitlement, never a plan name');
  const layout = read('src/views/buyer/layout.js');
  assert.match(/export function buyerPage\([\s\S]*?\n}\n/.exec(layout)[0], /madeWithFooter\(business\.madeWith, utility\)/, 'buyerPage adds it');
  const store = read('src/views/store.js');
  assert.match(/export function storeLayout\([\s\S]*?\n}\n/.exec(store)[0], /madeWithFooter\(settings\.madeWith, utility\)/, 'storeLayout adds it');
  assert.match(read('src/views/buyer/index.js'), /loadMadeWith\(/, 'loadBuyerLayout loads it');
  assert.match(read('src/modules/brand/index.js'), /loadMadeWith\(/, 'buyerSettings loads it');

  // No page draws its own badge, and every loader gets the config, so the link is this server's sign-up page.
  const files = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(path.join(repoRoot, dir), { withFileTypes: true })) {
      const rel = `${dir}/${entry.name}`;
      if (entry.isDirectory()) walk(rel);
      else if (entry.name.endsWith('.js')) files.push(rel);
    }
  };
  walk('src');
  const loaderCall = /\b(loadBuyerLayout|buyerSettings)\(([^()]*)\)/g;
  for (const file of files) {
    const text = read(file);
    if (file !== 'src/views/buyer/made-with.js') assert.doesNotMatch(text, /class="made-with|Made with Bhava<\//, `${file} draws its own badge`);
    for (const m of text.matchAll(loaderCall)) {
      if (/export (async )?function/.test(text.slice(Math.max(0, m.index - 30), m.index))) continue;
      assert.match(m[2], /,/, `${file}: ${m[0]} is not handed the config`);
    }
  }

  // A full HTML page is drawn only by a buyer shell, or by a page that is not a business's buyer page (listed with why).
  const NOT_BUYER = {
    'src/modules/compliance/index.js': 'the paused-store notice, a 503 in place of every page',
    'src/modules/accounts/web.js': 'the sign-in host',
    'src/modules/signup/held-page.js': 'the sign-in host',
    'src/modules/ig-connect/pages.js': 'Bhava\'s own pages; its seller privacy page goes through storeLayout',
    'src/modules/reports/pages.js': 'the owner\'s printed report',
    'src/modules/reports/render.js': 'the owner\'s printed report',
    'src/modules/notifications/email.js': 'an email',
    'src/modules/notifications/pipeline.js': 'an email',
    'src/modules/order-alerts/messages.js': 'an email',
    'src/modules/abandoned-cart/reminders.js': 'an email',
    'src/modules/reviews/page-hook.js': 'changes a page as it is sent',
  };
  // The one opt-out: every utility page names its kind, from UTILITY_PAGES, and only these renderers do. A new utility page is
  // added here on purpose; any other page is a content page and carries the badge.
  const UTILITY_RENDERERS = {
    'src/modules/abandoned-cart/restore.js': ['cart', 'cart'],
    'src/modules/cart/index.js': ['cart'],
    'src/modules/checkout/pages.js': ['checkout', 'orders'],
    'src/modules/consent/views.js': ['policy'],
    'src/modules/ig-connect/pages.js': ['seller-privacy'],
    'src/modules/leads/pages.js': ['lead', 'lead'],
    'src/modules/loyalty/index.js': ['account', 'account'],
    'src/modules/returns/index.js': ['orders', 'orders'],
    'src/modules/shipping/pages.js': ['orders'],
    'src/modules/shoppers/views.js': ['account'],
    'src/modules/storefront/pages.js': ['about', 'offline'],
    'src/modules/wishlist/index.js': ['account'],
    'src/views/buyer/layout.js': ['not-found'],
    'src/views/store.js': ['about', 'checkout', 'orders', 'sign-in', 'sign-in', 'account', 'not-found'],
  };
  const found = {};
  for (const file of files) {
    const kinds = [...read(file).matchAll(/\butility: '([\w-]+)'/g)].map((m) => m[1]);
    if (kinds.length) found[file] = kinds;
  }
  assert.deepEqual(found, UTILITY_RENDERERS, 'the utility pages are exactly the listed ones');
  const { UTILITY_PAGES, madeWithFooter } = await import('../../../src/views/buyer/made-with.js');
  for (const kinds of Object.values(found)) for (const kind of kinds) assert.ok(UTILITY_PAGES.includes(kind), `${kind} is on UTILITY_PAGES`);
  assert.throws(() => madeWithFooter({ link: '' }, 'no-such-kind'), /Not a utility page kind/);
  assert.equal(String(madeWithFooter({ link: '' }, 'checkout')), '');
  assert.match(String(madeWithFooter({ link: '' })), /Made with Bhava/);
  // Content renderers name no utility kind, so they always get the badge.
  for (const file of ['src/modules/creator/pages.js', 'src/modules/pages/view.js', 'src/modules/categories/pages.js']) assert.equal(found[file], undefined, file);
  for (const fn of ['homePage', 'shopPage', 'productPage', 'reelStorePage', 'reelsFeedPage']) {
    const body = new RegExp(`export function ${fn}\\([\\s\\S]*?\\n}\\n`).exec(store)[0];
    assert.doesNotMatch(body, /utility:/, `store.js ${fn} is a content page`);
  }

  const SHELLS = ['src/views/buyer/layout.js', 'src/views/store.js'];
  for (const file of files) {
    if (!/<!doctype html/i.test(read(file)) || SHELLS.includes(file)) continue;
    assert.ok(Object.hasOwn(NOT_BUYER, file), `${file} draws a whole page outside the buyer shells`);
  }
});
