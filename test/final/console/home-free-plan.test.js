// HOME-FREE-PLAN-2026-12-14: a brand-new Free business's owner console showed "This page didn't load. Check your connection"
// on Home, Setup checklist and Settings. Root cause: two endpoints shared one query key. Home and Settings cached
// settings.setup ({ testMode, instagram, checklist }) under ['setup'], and the Setup checklist cached setup.get ({ steps, ... })
// under the same key, so whichever page ran second read the other's answer and threw while rendering (status.instagram.connected,
// checklist.steps.some), and the screen boundary called that a connection problem. Also covered here: Home asks only for what
// the plan includes and a card that fails never breaks the page; a plan refusal reads as an upgrade note, never as a failure;
// the screen boundary keeps "check your connection" for pages that didn't download; Reels asks Instagram for posts only once
// Instagram is connected; and the server logs every plan refusal with route, business and reason. Pure modules and source
// checks, as the other console tests, plus one router check on the real app. The browser sweep is e2e/p7/console/plan-pages.spec.js.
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

// billing.features for a plan, as the server answers it (only what these checks read).
const features = (plan, on) => ({ plan, features: Object.fromEntries(on.map((name) => [name, { on: true, limit: null }])), switches: {} });
const FREE = features('free', ['automations', 'analytics', 'reach_guard', 'catalog', 'creator_page', 'reel.products', 'triggers.comment']);
const STORE = features('t3', [...Object.keys(FREE.features), 'store.checkout', 'store.payments', 'shop_page']);

test('the root cause: one query key never names two different endpoints anywhere in the console', () => {
  const owners = new Map();
  for (const file of sourceFiles('console/src')) {
    const text = read(file);
    for (const match of text.matchAll(/use(?:Infinite)?Query\(\{\s*queryKey:\s*(\[[^\]]*\])[\s\S]{0,200}?queryFn:\s*(?:\(\)\s*=>\s*|\([^)]*\)\s*=>\s*)?([\w.]+)/g)) {
      const key = match[1].replace(/\s+/g, '');
      if (!/^\[('[^']*'|"[^"]*"|,)*\]$/.test(key)) continue; // keys with variables are built per thing; literal keys must be unique
      const fetcher = match[2];
      const seen = owners.get(key) ?? new Map();
      seen.set(fetcher, [...(seen.get(fetcher) ?? []), file]);
      owners.set(key, seen);
    }
  }
  assert.ok(owners.size > 50, `found only ${owners.size} literal query keys: the scan is not reading the console`);
  const shared = [...owners].filter(([, fetchers]) => fetchers.size > 1).map(([key, fetchers]) => `${key}: ${[...fetchers].map(([fn, files]) => `${fn} (${files.join(', ')})`).join(' vs ')}`);
  assert.deepEqual(shared, [], 'a query key shared by two endpoints hands one page the other page\'s answer');
});

test('Home and Settings read settings.setup and the Setup checklist reads setup.get, each under its own named key', async () => {
  const { SETTINGS_SETUP_KEY, SETUP_KEY } = await load('console/src/lib/api/keys.js');
  assert.notDeepEqual(SETTINGS_SETUP_KEY, SETUP_KEY);
  for (const file of ['console/src/features/home/HomePage.jsx', 'console/src/features/settings/SettingsPage.jsx']) {
    assert.match(read(file), /queryKey: SETTINGS_SETUP_KEY, queryFn: api\.settings\.setup/, `${file} reads settings.setup under SETTINGS_SETUP_KEY`);
  }
  assert.match(read('console/src/features/setup/SetupPage.jsx'), /queryKey: SETUP_KEY, queryFn: \(\) => api\.setup\.get\(\)/);
});

test('Home shows a Free business only the cards its plan includes; Store adds Latest orders', async () => {
  const { homePanels } = await load('console/src/features/home/panels.js');
  const everyone = () => true;
  assert.deepEqual(homePanels({ planFeatures: FREE, allowed: everyone }), ['setup', 'stats', 'reels', 'activity']);
  assert.deepEqual(homePanels({ planFeatures: STORE, allowed: everyone }), ['setup', 'stats', 'reels', 'orders', 'activity']);
  // While the plan loads, nothing that needs it is asked for; when it can't be read the server decides, as it does anyway.
  assert.deepEqual(homePanels({ planFeatures: undefined, allowed: everyone }), ['setup', 'reels', 'activity']);
  assert.deepEqual(homePanels({ planFeatures: null, allowed: everyone }), ['setup', 'stats', 'reels', 'orders', 'activity']);
});

test('the numbers card leaves orders, revenue and "needs you" out of a plan without a store', async () => {
  const { statTiles, hasStore } = await load('console/src/features/home/panels.js');
  assert.deepEqual(statTiles(FREE), ['dms', 'visits']);
  assert.deepEqual(statTiles(STORE), ['dms', 'visits', 'orders', 'revenue']);
  assert.equal(hasStore(FREE), false);
  assert.equal(hasStore(STORE), true);
});

test('each Home card renders inside its own boundary, so a card that throws costs that card and never the page', () => {
  const home = read('console/src/features/home/HomePage.jsx');
  assert.match(home, /<CardBoundary key=\{key\}>/);
  assert.match(home, /homePanels\(\{ planFeatures, allowed:/);
  assert.match(read('console/src/design/index.jsx'), /export class CardBoundary extends Component/);
});

test('a plan refusal is told apart from a failure: 403 with a plan code or reason, never a network error or another 403', async () => {
  const { isPlanRefusal } = await load('src/contracts/api/plan.js');
  const { planRefused } = await load('console/src/lib/plan.js');
  for (const error of [
    { status: 403, code: 'plan.feature_off', reason: 'plan' },
    { status: 403, code: 'plan.limit_reached', reason: 'plan' },
    { status: 403, code: 'forbidden', reason: 'plan.not_included' },
    { status: 403, code: 'forbidden', reason: 'plan' },
    { status: 403, code: 'plan.limit_reached', reason: 'plan.fair_use' },
  ]) {
    assert.equal(isPlanRefusal(error), true, JSON.stringify(error));
    assert.equal(planRefused(error), true, JSON.stringify(error));
  }
  for (const error of [{ status: 0 }, { status: 500, code: 'internal' }, { status: 403, code: 'forbidden' }, { status: 403, code: 'forbidden', reason: 'signup.pending' }, { status: 409, code: 'conflict' }, null, undefined]) {
    assert.equal(planRefused(error), false, JSON.stringify(error));
  }
});

test('every Loadable card shows the upgrade note for a plan refusal, and "check your connection" only when nothing came back', () => {
  const design = read('console/src/design/index.jsx');
  const loadable = design.slice(design.indexOf('export function Loadable'), design.indexOf('export function SearchField'));
  assert.match(loadable, /if \(planRefused\(query\.error\)\) return <PlanNote error=\{query\.error\} \/>;/);
  assert.match(design, /export function PlanNote/);
  assert.match(design, /PLAN_REFUSAL_TITLE/);
  const errorState = design.slice(design.indexOf('export function ErrorState'), design.indexOf('export function NotFoundState'));
  assert.match(errorState, /error\?\.status === 0/, 'the connection words are for a request that never got an answer');
});

test('the screen boundary says "check your connection" only when the page did not download', async () => {
  const { isChunkLoadError } = await load('console/src/lib/screen-error.js');
  assert.equal(isChunkLoadError(new TypeError('Failed to fetch dynamically imported module: https://x/assets/HomePage-1.js')), true);
  assert.equal(isChunkLoadError(new TypeError('Importing a module script failed.')), true);
  assert.equal(isChunkLoadError(new TypeError('error loading dynamically imported module')), true);
  assert.equal(isChunkLoadError(Object.assign(new Error('x'), { name: 'ChunkLoadError' })), true);
  assert.equal(isChunkLoadError(new TypeError("Cannot read properties of undefined (reading 'connected')")), false);
  assert.equal(isChunkLoadError(undefined), false);
  const app = read('console/src/App.jsx');
  const boundary = app.slice(app.indexOf('class ScreenBoundary'), app.indexOf('function Screen()'));
  assert.match(boundary, /isChunkLoadError\(this\.state\.error\)/);
  assert.match(boundary, /Something went wrong on this page/);
});

test('Reels asks Instagram for posts only once Instagram is connected, and says how to connect otherwise', async () => {
  const { postsLookup } = await load('console/src/features/reels/lookup.js');
  assert.equal(postsLookup(undefined), 'wait');
  assert.equal(postsLookup({ status: 'not_connected' }), 'connect');
  assert.equal(postsLookup({ status: 'reconnect_needed' }), 'reconnect');
  assert.equal(postsLookup({ status: 'deauthorized' }), 'reconnect');
  assert.equal(postsLookup({ status: 'connected' }), 'load');
  assert.equal(postsLookup(null), 'load'); // the connection could not be read: ask, and let the answer speak
  const page = read('console/src/features/reels/ReelsPage.jsx');
  assert.match(page, /enabled: lookup === 'load'/);
});

test('the server logs each plan refusal at info with route, business and reason, and nothing personal', async () => {
  const { setLogSink } = await import('../../../src/platform/log.js');
  const { MODULES } = await import('../../../src/modules/index.js');
  const { ApiError } = await import('../../../src/contracts/api/index.js');
  const { OWNER, startApp } = await import('../../helpers.js');
  const lines = [];
  setLogSink((line, level) => lines.push({ ...JSON.parse(line), level }));
  const app = await startApp({
    modules: [...MODULES.filter((m) => m.name !== 'admin-api'), { name: 'probe', api: () => ({ 'products.get': () => { throw new ApiError('forbidden', 'Your plan doesn’t include this.', { reason: 'plan' }); } }) }],
  });
  try {
    await app.db.platform.query("UPDATE tenants SET plan = 'free' WHERE id = $1", [app.tenant.id]);
    const login = await fetch(`${app.base}/api/v1/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(OWNER) });
    const headers = { authorization: `Bearer ${(await login.json()).token}`, 'content-type': 'application/json' };
    const gated = await fetch(`${app.base}/api/v1/categories/123/reels/pin`, { method: 'POST', headers, body: JSON.stringify({ pageId: 1 }) });
    assert.equal(gated.status, 403);
    assert.equal((await gated.json()).code, 'plan.feature_off');
    const handler = await fetch(`${app.base}/api/v1/products/9`, { headers });
    assert.equal(handler.status, 403);

    const refused = lines.filter((line) => line.msg === 'api.plan_refused');
    assert.deepEqual(refused.map(({ level, route, tenantId, code, reason }) => ({ level, route, tenantId, code, reason })), [
      { level: 'info', route: 'categories.pin', tenantId: app.tenant.id, code: 'plan.feature_off', reason: 'plan.not_included' },
      { level: 'info', route: 'products.get', tenantId: app.tenant.id, code: 'forbidden', reason: 'plan' },
    ]);
    assert.equal(refused[0].feature, 'category_sequences');
    assert.ok(!JSON.stringify(lines).includes(OWNER.phone));
    assert.equal(lines.filter((line) => line.msg === 'api.forbidden').length, 0, 'a plan refusal is not logged as a forbidden call');
  } finally {
    setLogSink((line, level) => (level === 'error' ? process.stderr : process.stdout).write(`${line}\n`));
    app.close();
  }
});
