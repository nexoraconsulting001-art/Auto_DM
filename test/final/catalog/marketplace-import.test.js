// A pasted marketplace link (Amazon, Flipkart, Meesho, Myntra, AJIO) whose page can't be read by another app: the owner is told so
// in plain words, the link is kept as the draft's address for the Buy button, and nothing is saved (no product, no failed item).
// Their bot protection is never worked around. Own websites keep importing as before. Every site here is a fixture in the
// site simulator; nothing reaches a real one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { IMPORT_REASONS, isMarketplaceUrl } from '../../../src/contracts/catalog.js';
import { linkResultView } from '../../../console/src/features/imports/form.js';
import { openWorld } from '../../p3/catalog/support.js';

const FRIENDLY = "This site doesn't let other apps read its pages. Add the product's name, price and photos yourself. We'll keep this link as the Buy button.";

const html = (head, body = '') => `<!doctype html><html lang="en"><head><meta charset="utf-8">${head}</head><body>${body}</body></html>`;

/** What a marketplace serves an app instead of the product: a captcha, a robot check, a plain refusal. */
function addMarketplaces(sites) {
  sites.site('amazon.in', {
    pages: {
      '/dp/B0TESTKURTA': {
        body: html(
          '<title>Amazon.in</title>',
          '<h4>Enter the characters you see below</h4><p>Sorry, we just need to make sure you\'re not a robot. For best results, please make sure your browser is accepting cookies.</p>'
          + '<form method="get" action="/errors/validateCaptcha"><img src="https://images-na.ssl-images-amazon.com/captcha/abc/Captcha_xyz.jpg"><input name="field-keywords"></form>',
        ),
      },
    },
  });
  sites.site('flipkart.com', {
    pages: {
      // Shop-wide tags on the robot page, so it would otherwise read as a product called "Flipkart".
      '/cotton-kurta/p/itm0test': {
        body: html(
          '<title>Robot Check | Flipkart</title><meta property="og:title" content="Flipkart"><meta property="og:image" content="https://flipkart.com/logo.png"><meta property="og:type" content="website">',
          '<h1>Are you a human?</h1><p>Please confirm you are not a robot to continue.</p><div class="g-recaptcha" data-sitekey="x"></div>',
        ),
      },
    },
  });
  sites.site('meesho.com', {
    pages: { '/cotton-kurta/p/4abcd': { status: 403, body: html('<title>Access Denied</title>', '<h1>Access Denied</h1>') } },
  });
}

/** A Shopify-like own website: its product JSON is switched off, so the page's JSON-LD is read. */
function addOwnSite(sites) {
  const product = {
    '@context': 'https://schema.org', '@type': 'Product', name: 'Block-print cotton kurta', description: 'Hand block-printed, 100% cotton.',
    image: ['https://kurtahouse.example/cdn/shop/files/kurta.png'], sku: 'KH-BP-1',
    offers: { '@type': 'Offer', price: '1,499.00', priceCurrency: 'INR', availability: 'https://schema.org/InStock' },
  };
  sites.site('kurtahouse.example', {
    pages: {
      '/': { body: html('<title>Kurta House</title><meta property="og:site_name" content="Kurta House"><meta property="og:title" content="Kurta House">', '<h1>Kurta House</h1>') },
      '/products/block-print-kurta': { body: html(`<title>Block-print cotton kurta | Kurta House</title><script>window.Shopify = {};</script><script type="application/ld+json">${JSON.stringify(product)}</script>`) },
    },
  });
}

const link = (shop, url) => shop.post('/imports/link', { url }, 200);
const productRows = async (shop) => (await shop.sql('SELECT count(*)::int AS n FROM products WHERE tenant_id = $1', [shop.tenantId]))[0].n;

test('marketplace hosts are known by name, on any Amazon domain, and own websites are not among them', () => {
  for (const url of ['https://www.amazon.in/dp/B0X', 'https://amazon.com/dp/B0X', 'https://www.amazon.co.uk/gp/product/B0X', 'https://amzn.in/d/abc', 'https://www.flipkart.com/x/p/itm1', 'https://dl.flipkart.com/s/abc', 'https://www.meesho.com/x/p/1', 'https://www.myntra.com/kurtas/x/123/buy', 'https://www.ajio.com/x/p/4600'])
    assert.equal(isMarketplaceUrl(url), true, url);
  for (const url of ['https://kurtahouse.example/products/x', 'https://shop.example/products/brass-planter', 'https://notamazon.in/dp/x', 'https://amazon.in.example/dp/x', 'https://myflipkart.com/p/1', 'not a link'])
    assert.equal(isMarketplaceUrl(url), false, url);
  assert.equal(IMPORT_REASONS.marketplace, FRIENDLY);
});

test('an Amazon captcha page, a Flipkart robot check and a Meesho 403 each give the friendly answer, keep the link, and save nothing', async (t) => {
  const world = await openWorld(t);
  addMarketplaces(world.sites);
  const shop = await world.addShop();

  const cases = [
    ['amazon.in captcha', 'https://www.amazon.in/dp/B0TESTKURTA?utm_source=ig', 'https://amazon.in/dp/B0TESTKURTA', 'amazon.in'],
    ['flipkart robot check', 'https://www.flipkart.com/cotton-kurta/p/itm0test', 'https://flipkart.com/cotton-kurta/p/itm0test', 'flipkart.com'],
    ['meesho 403', 'https://www.meesho.com/cotton-kurta/p/4abcd', 'https://meesho.com/cotton-kurta/p/4abcd', 'meesho.com'],
  ];
  for (const [label, pasted, kept, host] of cases) {
    const dialsBefore = world.sites.dials.filter((d) => d.host === host).length;
    const result = await link(shop, pasted);
    assert.deepEqual(
      [result.status, result.reason, result.message, result.itemId, result.productId, result.readFrom],
      ['manual', 'marketplace', FRIENDLY, null, null, ''],
      label,
    );
    assert.ok(result.draft, `${label}: a draft to start the form from`);
    assert.equal(result.draft.externalUrl, kept, `${label}: the pasted address is kept for the Buy button`);
    assert.deepEqual([result.draft.name, result.draft.pricePaise, result.draft.images], ['', null, []], `${label}: nothing from the robot page is taken as the product`);
    assert.equal(world.sites.dials.filter((d) => d.host === host).length - dialsBefore, 1, `${label}: asked once, never again to get around the refusal`);

    const view = linkResultView(result);
    assert.notEqual(view.tone, 'bad', `${label}: not an error card`);
    assert.equal(view.text, FRIENDLY, label);
    assert.equal(view.manual, true, `${label}: the owner is offered the form`);
    assert.ok(!view.review, `${label}: there is nothing read to check`);
  }

  assert.equal(await productRows(shop), 0, 'no empty product row');
  assert.deepEqual(await shop.products(), []);
  assert.deepEqual((await shop.json('/imports')).items, [], 'no failed import kept against the business either');
});

test('an own website with a Shopify-like page and JSON-LD still imports as before', async (t) => {
  const world = await openWorld(t);
  addOwnSite(world.sites);
  const shop = await world.addShop();
  const result = await link(shop, 'https://kurtahouse.example/products/block-print-kurta');
  assert.deepEqual([result.status, result.readFrom, result.reason], ['draft', 'json_ld', null]);
  assert.deepEqual([result.draft.name, result.draft.pricePaise, result.draft.inStock, result.draft.externalUrl], ['Block-print cotton kurta', 149900, true, 'https://kurtahouse.example/products/block-print-kurta']);
  assert.ok(result.itemId, 'a draft to check and save');
  assert.equal(linkResultView(result).review, true);
  assert.equal(await productRows(shop), 0, 'nothing is saved until the owner saves it');
});
