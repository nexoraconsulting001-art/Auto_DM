// PRD 2, 3 and 8.14: the Free creator page and its made-with mark (U-07, U-08). Moved from test/later, where it waited for
// Phase 7; the test for the clean DM stays in test/p0/spec-p0/white-label.test.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addBusiness, addReel, assertBuyerPageClean, hit, need, noPlatformName, setPlan, signIn, startWorld } from '../../p0/spec-p0/support.js';
import { buyerPaths } from '../../p0/spec-p0/surfaces.js';

const REEL = '17900000000000030';

async function creator(t) {
  const app = await startWorld(t);
  const priya = await addBusiness(app, { slug: 'priya', name: 'Priya Styles', plan: 'free' });
  await addReel(priya, REEL);
  // The creator page is the business's own to switch on (8.14): the owner names it and turns it on, as in the console.
  const token = await signIn(app, priya);
  need(await hit(app, '/api/v1/creator-page', { host: priya.host, method: 'PATCH', token, body: { slug: 'priya', enabled: true } }), 200, 'Turning the creator page on');
  return { app, priya, page: () => hit(app, buyerPaths.creatorPage('priya'), { host: priya.host }) };
}

const MARK = /Made with Bhava/i;

test('U-07: a Free creator\'s page shows the made-with mark', async (t) => {
  const { page } = await creator(t);
  const res = need(await page(), 200, 'The creator page');
  assert.match(res.text, MARK);
});

// BRANDING-BY-PLAN-2026-12-15: the owner's decision puts the mark on Automation (Tier 1) too, on the pages it is given free
// (migration 1096). So the upgrade that removes the mark at once is now the one to a page plan, Catalog (Tier 2).
test('U-08: Tier 1 keeps the mark; upgrading to a page plan (Tier 2) removes it at once, and no buyer surface shows the platform', async (t) => {
  const { app, priya, page } = await creator(t);
  assert.match(need(await page(), 200, 'The creator page on Free').text, MARK);
  await setPlan(app, priya, 't1');
  assert.match(need(await page(), 200, 'The creator page on Tier 1').text, MARK, 'Automation carries the mark on its free pages');
  await setPlan(app, priya, 't2');
  const after = need(await page(), 200, 'The creator page after upgrading');
  assert.doesNotMatch(after.text, MARK);
  noPlatformName('The creator page after upgrading', after.text);
  noPlatformName('The creator page headers after upgrading', after.headers);
  await assertBuyerPageClean(app, priya, '/');
  // Tier 2 has the shop page (shop_page, Catalog and up), and it is clean too.
  await assertBuyerPageClean(app, priya, '/shop');
  // Tier 1 has no shop page (shop_page is Catalog and up, migration 004): /shop sends the buyer to the creator page, and the
  // redirect itself names no platform (PAGE-SWEEP-2026-12-14 PS-3).
  await setPlan(app, priya, 't1');
  const shop = need(await hit(app, '/shop', { host: priya.host }), 302, 'The shop address on Tier 1');
  assert.equal(shop.headers.location, buyerPaths.creatorPage('priya'), 'to the creator page');
  noPlatformName('The shop redirect', shop.text);
  noPlatformName('The shop redirect headers', shop.headers);
});
