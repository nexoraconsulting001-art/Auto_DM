// PAGE-SWEEP-2026-12-14, owner console.
//
// 1. /pages/new asked GET /api/v1/page-media with no Instagram connected; the server answers 409 and the page showed the alert
//    "We couldn't load your posts". Root cause: the Reels fix (2283842) checked the connection inside Reels only
//    (features/reels/lookup.js), so every other screen that lists the account's posts still asked blind: the landing-page
//    picker, a reel's own page (/reels/<id> looked the post up) and the automation post picker (asked while the connection
//    was still loading). Now one hook (lib/useInstagramLookup.js over the pure lib/instagram-lookup.js) answers whether to ask,
//    and every caller of the account's posts waits for it and shows a calm "Connect Instagram" note instead.
// 2. The Free owner's checklist (settings.setup, the Home "Setup" card) listed store steps ("Add your store details", "Get your
//    first order") on plans with no store. Root cause: src/modules/admin-api/setup.js built a fixed list of six steps from the
//    Phase 0 store, never reading the plan. Now each step names the feature it needs (CHECKLIST_FEATURES) and the list follows
//    the business's entitlements; the Home card says "Set up your store" only with a store.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (file) => fs.readFileSync(path.join(repoRoot, file), 'utf8');
const load = (file) => import(new URL(`../../../${file}`, import.meta.url).href);

function sourceFiles(dir) {
  return fs.readdirSync(path.join(repoRoot, dir), { withFileTypes: true }).flatMap((entry) => {
    const rel = `${dir}/${entry.name}`;
    if (entry.isDirectory()) return sourceFiles(rel);
    return /\.(jsx?|mjs)$/.test(entry.name) ? [rel] : [];
  });
}

/** The client calls that list the account's Instagram posts: the server refuses each (409) while nothing is connected. */
const POSTS_CALLS = /api\.(pages\.media|reels\.instagramPosts|instagram\.media)\b/;
/** Sign-up asks for the reels on the step after "Connect Instagram", which it shows only once connected. */
const AFTER_CONNECT = new Set(['console/src/features/signup/SignupPage.jsx']);

test('the lookup is one pure rule, shared: wait, connect, reconnect or load', async () => {
  const { postsLookup } = await load('console/src/lib/instagram-lookup.js');
  assert.equal(postsLookup(undefined), 'wait');
  assert.equal(postsLookup({ status: 'not_connected' }), 'connect');
  assert.equal(postsLookup({ status: 'reconnect_needed' }), 'reconnect');
  assert.equal(postsLookup({ status: 'deauthorized' }), 'reconnect');
  assert.equal(postsLookup({ status: 'active' }), 'load');
  assert.equal(postsLookup(null), 'load');
  const reels = await load('console/src/features/reels/lookup.js');
  assert.equal(reels.postsLookup, postsLookup, 'Reels uses the same rule');
  assert.match(read('console/src/lib/useInstagramLookup.js'), /queryKey: \['instagram-connection'\], queryFn: \(\) => api\.instagram\.connection\(\)/);
});

test('the root cause: every console screen that lists the account\'s posts asks only once Instagram is connected', () => {
  const callers = sourceFiles('console/src').filter((file) => POSTS_CALLS.test(read(file)) && !file.includes('/lib/api/'));
  assert.ok(callers.includes('console/src/features/pages/NewPagePage.jsx'), `the scan found ${callers.join(', ')}`);
  const blind = callers.filter((file) => !AFTER_CONNECT.has(file) && !/useInstagramLookup\(\)/.test(read(file)));
  assert.deepEqual(blind, [], 'a screen that asks for posts without the connection lookup gets a 409 when nothing is connected');
});

test('/pages/new: no page-media call without a connection, and a calm Connect Instagram note instead of an error', () => {
  const page = read('console/src/features/pages/NewPagePage.jsx');
  assert.match(page, /usePagedList\('page-media', api\.pages\.media, \{ kind \}, \{ retry: false, enabled: lookup === 'load' \}\)/);
  assert.match(page, /<InstagramConnectNote lookup=\{lookup\}/);
  const note = read('console/src/components/InstagramConnectNote.jsx');
  assert.match(note, /to="\/connect"/, 'the Instagram connection page');
  assert.match(note, /Connect Instagram/);
  assert.doesNotMatch(note, /role="alert"|tone="bad"/, 'a note, not an error');
});

test('a reel\'s own page and the automation picker wait for the connection too', () => {
  const reel = read('console/src/features/reels/ReelFormPage.jsx');
  assert.match(reel, /enabled: needsLookup && lookup === 'load'/);
  const picker = read('console/src/features/automations/MediaPicker.jsx');
  assert.match(picker, /lookup === 'load' \? \(/, 'the grid (and its media call) only once connected');
});

test('checklist steps follow the plan: store steps need store.checkout, products need catalog', async () => {
  const { CHECKLIST_FEATURES } = await load('src/modules/admin-api/setup.js');
  assert.equal(CHECKLIST_FEATURES.order, 'store.checkout');
  assert.equal(CHECKLIST_FEATURES.store_details, 'store.checkout');
  assert.equal(CHECKLIST_FEATURES.products, 'catalog');
  assert.equal(CHECKLIST_FEATURES.instagram, undefined, 'every plan connects Instagram');
});

test('settings.setup on Free has no store steps; on Store it has all six', async () => {
  const { startApp, login } = await import('../../helpers.js');
  const app = await startApp();
  try {
    const { cookie } = await login(app.base, { csrfPage: '/admin' });
    const steps = async () => (await (await fetch(`${app.base}/api/v1/settings/setup`, { headers: { cookie } })).json()).checklist.steps.map((s) => s.key);
    const features = async (plan) => new Set((await app.db.platform.query('SELECT feature FROM plan_features WHERE plan_code = $1', [plan])).map((r) => r.feature));

    const free = await steps();
    assert.equal(free.includes('order'), false, 'Free: no "Get your first order"');
    assert.equal(free.includes('store_details'), false, 'Free: no "Add your store details"');
    assert.equal(free[0], 'instagram');
    assert.equal(free.includes('products'), (await features('free')).has('catalog'), 'products only with catalog');

    await app.db.platform.query("UPDATE tenants SET plan = 't3' WHERE id = $1", [app.tenant.id]);
    assert.deepEqual(await steps(), ['instagram', 'store_details', 'products', 'reel', 'comment', 'order']);

    // A business's own switch-off wins, as everywhere else.
    await app.db.platform.query("INSERT INTO tenant_features (tenant_id, feature, enabled) VALUES ($1, 'store.checkout', false)", [app.tenant.id]);
    assert.equal((await steps()).includes('order'), false);
  } finally {
    app.close();
  }
});

test('the Home card says "Set up your store" only to a business with a store', () => {
  const home = read('console/src/features/home/HomePage.jsx');
  assert.doesNotMatch(home, /<h2 id="setup-title">Set up your store<\/h2>/, 'not a fixed heading');
  assert.match(home, /hasStore\(planFeatures\) \? 'Set up your store' : 'Get set up'/);
});
