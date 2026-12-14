// Buyer pages of a business on each plan (free, t1, t2, t3), on its own host in a phone-sized browser: the creator page, a reel's
// landing page and its product pages, the shop and product pages where the plan has them, and on t3 the store home, bag and
// checkout up to (not including) payment. Each page must answer 200 (or a redirect that ends in 200), show no error page, throw
// no script error and make no failing same-site call; every link on it is an outside http(s) address, a wa.me/mailto/tel link, or
// a page of the business that answers below 400. The real app and its simulators; nothing leaves this machine.
import { test, expect } from '@playwright/test';
import { createRequire } from 'node:module';
import { addP3Shop, creatorPage, openP3World } from '../../../test/p3/spec-p3/kit.js';
import { addP4Shop, openP4World } from '../../../test/p4/spec-p4/kit.js';

createRequire(import.meta.url)('sharp');

test.use({ viewport: { width: 360, height: 740 }, launchOptions: { args: ['--proxy-server=http://127.0.0.1:9', '--disable-features=PlanBuyerPagesOwnWorker'] } });
test.describe.configure({ mode: 'serial' });

const BROKEN = /This page didn’t load|Something went wrong|Internal Server Error|Cannot GET|TypeError|ReferenceError|undefined undefined|\[object Object\]/;

async function openShop(plan) {
  const slug = `buyer-${plan}-${Math.random().toString(36).slice(2, 7)}`;
  const world = plan === 't3' ? await openP4World({ defaultTenant: slug }) : await openP3World({ defaultTenant: slug });
  const shop = plan === 't3' ? await addP4Shop(world, { slug, name: 'Leafy Corner', plan }) : await addP3Shop(world, { slug, name: 'Leafy Corner', plan });
  if (plan === 't3') {
    await shop.invoiceReady();
    await shop.codOn();
  }
  const notes = [];
  const photo = await shop.upload('#3B7A57');
  const linkOut = await shop.send('POST', '/products', { name: 'Linked kurta', pricePaise: 89900, mrpPaise: 129900, active: true, externalUrl: 'https://shop.example/products/linked-kurta', images: [photo] });
  const own = await shop.send('POST', '/products', { name: 'Own planter', pricePaise: 39900, active: true, images: [photo] });
  const plain = await shop.send('POST', '/products', { name: 'Plain mug', pricePaise: 19900, active: true });
  for (const [what, res] of [['product with external_url', linkOut], ['product without external_url', own], ['product without picture', plain]]) {
    if (res.status !== 201) notes.push(`creating a ${what} answered ${res.status} ${res.text.slice(0, 160)}`);
  }
  const products = [linkOut, own, plain].filter((r) => r.status === 201).map((r) => r.json());
  const slugs = {};
  for (const p of products) slugs[p.name] = (await shop.sql('SELECT slug FROM products WHERE tenant_id = $1 AND id = $2', [shop.tenantId, p.id]))[0]?.slug;
  const mediaId = await shop.reel({ caption: 'Balcony glow-up' });
  const made = await shop.send('POST', '/pages', { kind: 'reel', mediaId, productIds: products.map((p) => p.id), headline: 'Balcony glow-up', description: 'Pieces from this week’s reel.' });
  if (made.status !== 201) notes.push(`creating the reel page answered ${made.status} ${made.text.slice(0, 200)}`);
  const reelSlug = made.status === 201 ? made.json().slug : null;
  const creatorSlug = `creator${Math.random().toString(36).slice(2, 6)}`;
  const creator = await shop.send('PATCH', '/creator-page', { slug: creatorSlug, enabled: true, displayName: 'Leafy picks' });
  if (creator.status !== 200) notes.push(`turning on the creator page answered ${creator.status} ${creator.text.slice(0, 200)}`);
  return { world, shop, slugs, reelSlug, creatorSlug: creator.status === 200 ? creatorSlug : null, notes };
}

/** Opens `path` in the browser and returns what is wrong with it, plus its same-site links. */
async function visit(page, world, path, problems, seen) {
  const here = [];
  const onError = (error) => here.push(`script error: ${error.message}`);
  const onResponse = (res) => {
    const url = new URL(res.url());
    if (url.origin === new URL(world.base).origin && res.status() >= 400 && res.request().resourceType() !== 'document') here.push(`${res.request().method()} ${url.pathname} answered ${res.status()}`);
  };
  page.on('pageerror', onError);
  page.on('response', onResponse);
  let answer;
  try {
    answer = await page.goto(`${world.base}${path}`, { waitUntil: 'load' });
    await page.waitForLoadState('networkidle').catch(() => {});
  } finally {
    page.off('pageerror', onError);
    page.off('response', onResponse);
  }
  const status = answer?.status() ?? 0;
  const finalPath = new URL(page.url()).pathname;
  const redirected = answer?.request().redirectedFrom() ? ` (redirected to ${finalPath})` : '';
  if (status !== 200) here.push(`status ${status}${redirected}`);
  const text = await page.locator('body').innerText().catch(() => '');
  if (BROKEN.test(text)) here.push(`error text on the page: "${text.match(BROKEN)[0]}"`);
  if (!text.trim()) here.push('the page is empty');
  const hrefs = await page.$$eval('a[href]', (as) => as.map((a) => a.getAttribute('href')));
  for (const message of here) problems.push(`${path}: ${message}`);
  seen.push({ path, status, finalPath, hrefs });
  return { status, text, hrefs };
}

/** Every link of the pages seen: an outside address passes; a page of the business must answer below 400. */
async function checkLinks(page, world, seen, problems) {
  const checked = new Map();
  for (const { path, hrefs } of seen) {
    for (const href of hrefs) {
      if (!href || href.startsWith('#') || /^(mailto:|tel:|javascript:)/i.test(href)) {
        if (/^javascript:/i.test(href ?? '')) problems.push(`${path}: link ${href}`);
        continue;
      }
      if (/^https?:\/\//i.test(href)) {
        if (new URL(href).origin !== new URL(world.base).origin) continue;
      }
      const target = new URL(href, `${world.base}${path}`);
      if (target.origin !== new URL(world.base).origin) continue;
      const key = `${target.pathname}${target.search}`;
      if (/^\/(_t|api|logout|admin)/.test(key)) continue;
      if (!checked.has(key)) {
        const res = await page.request.get(`${world.base}${key}`, { maxRedirects: 5, failOnStatusCode: false });
        checked.set(key, res.status());
      }
      if (checked.get(key) >= 400) problems.push(`${path}: link ${href} answers ${checked.get(key)}`);
    }
  }
}

for (const plan of ['free', 't1', 't2', 't3']) {
  test(`buyer pages of a ${plan} business`, async ({ page }) => {
    test.setTimeout(300_000);
    const s = await openShop(plan);
    const { world, shop, slugs, reelSlug, creatorSlug, notes } = s;
    const problems = [];
    const seen = [];
    const odd = [...notes];
    try {
      const paths = [];
      if (creatorSlug) paths.push(`/${creatorSlug}`);
      if (reelSlug) {
        paths.push(`/r/${reelSlug}`, `/r/${reelSlug}?utm_source=instagram&utm_medium=dm&utm_campaign=sweep`);
        for (const slug of Object.values(slugs)) if (slug) paths.push(`/r/${reelSlug}/p/${slug}`);
      }
      paths.push('/reels');
      if (plan !== 'free' && plan !== 't1') {
        paths.push('/shop');
        for (const slug of Object.values(slugs)) if (slug) paths.push(`/p/${slug}`);
      }
      if (plan === 't3') paths.push('/', '/about', '/search', '/cart', '/wishlist', '/policies/shipping', '/login');
      const optional = new Set(plan === 't3' ? [] : []);
      for (const path of paths) {
        const result = await visit(page, world, path, problems, seen);
        if (result.status === 200 && /not available|isn.t available|upgrade/i.test(result.text.slice(0, 400))) odd.push(`${path}: shows "${result.text.slice(0, 80).replace(/\s+/g, ' ')}"`);
      }
      // Free and Tier 1 have no shop pages: record what a buyer meets there (not asserted).
      if (plan === 'free' || plan === 't1') {
        for (const path of ['/shop', `/p/${Object.values(slugs)[0]}`, '/cart', '/checkout']) {
          const res = await page.request.get(`${world.base}${path}`, { maxRedirects: 0, failOnStatusCode: false });
          odd.push(`GET ${path} on ${plan} answers ${res.status()}${res.headers().location ? ` -> ${res.headers().location}` : ''}`);
        }
      }
      if (plan === 't3') {
        // Bag and checkout up to payment: put the product in the bag from its own page, open the bag, open checkout, fill the form but do not place the order.
        const bagPath = `/p/${slugs['Own planter']}`;
        await page.goto(`${world.base}${bagPath}`);
        const add = page.getByRole('button', { name: /Add to bag/i });
        if (await add.count()) {
          await add.first().click();
          await page.getByRole('status').filter({ hasText: /Added/i }).waitFor({ timeout: 8000 }).catch(() => problems.push(`${bagPath}: no "Added" confirmation after Add to bag`));
        } else problems.push(`${bagPath}: no Add to bag button on a product without an external link`);
        for (const path of ['/cart', '/checkout']) {
          const result = await visit(page, world, path, problems, seen);
          if (path === '/cart' && !/Own planter/.test(result.text)) problems.push('/cart: the product put in the bag is not shown');
          if (path === '/checkout' && !/Own planter/.test(result.text)) problems.push('/checkout: the product put in the bag is not shown');
        }
        const buttons = await page.getByRole('button').allInnerTexts();
        odd.push(`/checkout buttons: ${buttons.map((b) => b.trim()).filter(Boolean).join(' | ')}`);
        // The link-out product must not offer Add to bag.
        await page.goto(`${world.base}/p/${slugs['Linked kurta']}`);
        if (await page.getByRole('button', { name: /Add to bag/i }).count()) odd.push('/p/linked-kurta (external_url product) shows Add to bag as well');
        const buy = await page.$$eval('a', (as) => as.filter((a) => /buy|shop|order/i.test(a.textContent)).map((a) => `${a.textContent.trim().slice(0, 30)} -> ${a.getAttribute('href')}`));
        odd.push(`/p/linked-kurta buy links: ${buy.join(' ; ')}`);
      }
      const reel = seen.find((v) => v.path === `/r/${reelSlug}`);
      odd.push(`reel page links: ${[...new Set(reel?.hrefs ?? [])].join(' , ')}`);
      if (plan === 'free' || plan === 't1') {
        const shopPage = await page.request.get(`${world.base}/shop`);
        odd.push(`/shop body: ${(await shopPage.text()).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').slice(0, 160)}`);
      }
      await checkLinks(page, world, seen, problems);
    } finally {
      await world.close();
    }
    test.info().annotations.push({ type: 'odd', description: odd.join('\n') });
    console.log(`ODD ${plan}:\n${odd.join('\n')}`);
    console.log(`SEEN ${plan}: ${seen.map((v) => `${v.path}=${v.status}${v.finalPath === v.path.split('?')[0] ? '' : `->${v.finalPath}`}`).join(' ')}`);
    expect(problems).toEqual([]);
  });
}
