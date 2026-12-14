// Owner console, every page a business on each plan can reach (menu entries, their tabs and sub-pages, Settings sub-pages,
// the Store pages, and pages that carry an id), opened by a full load and by moving inside the app (sweep.js). The test fails
// on any error page, card error, script error or failed API call. The real app on the built-in database, nothing mocked.
// Run one plan: SWEEP_PLAN=t3 e2e/p7/console/plan-pages-all.spec.js. Needs a console build (console/: vite build).
import { test, expect } from '@playwright/test';
import { openWorld, ownWorker } from './support.js';
import { CONSOLE_PATHS, failures, sweepConsole } from './sweep.js';

const { bindTenant } = await import('../../../src/repos/index.js');

const INSTAGRAM = ['/whatsapp', '/ai-replies', '/inbox/needs-human', '/inbox/why-no-dm'];
const CATALOG = ['/catalog/new', '/catalog/settings', '/categories/new', '/imports', '/products', '/products/new'];
const CATALOG_IDS = (ids) => [`/catalog/${ids.product}`, `/products/${ids.product}`, `/categories/${ids.category}`, `/categories/${ids.category}/reels`];
const PAGES = ['/pages/new', '/pages/settings', '/pages/layout', '/leads/form'];
const PAGE_IDS = (ids) => [`/pages/${ids.page}`];
const STORE = [
  '/orders/files', '/returns/settings', '/inventory/movements', '/coupons/new', '/reviews/saves', '/customers/shoppers', '/customers/data-requests',
  '/loyalty', '/loyalty/settings', '/payments/statement', '/store-settings/messages', '/store-settings/policies', '/store-settings/notice',
  '/store-settings/shopify', '/invoices', '/invoices/settings', '/shipping',
];
const INSIGHTS = ['/traffic/tags', '/explore', '/funnels', '/funnels/new', '/cohorts', '/reports/scheduled', '/settings/api-keys'];
const SETTINGS = ['/team', '/notifications/settings', '/compliance/log', '/compliance/settings', '/settings/devices', '/settings/install', '/my-app', '/team-feed'];

const unique = (list) => [...new Set(list)];
const pathsFor = (plan, ids) => {
  const base = [...CONSOLE_PATHS[plan], ...INSTAGRAM, ...CATALOG, ...CATALOG_IDS(ids), ...INSIGHTS, ...SETTINGS];
  if (plan === 'free' || plan === 't1') return unique(base);
  const t2 = [...base, ...PAGES, ...PAGE_IDS(ids)];
  return unique(plan === 't2' ? t2 : [...t2, ...STORE]);
};

test.use({ viewport: { width: 1366, height: 900 }, ...ownWorker('PlanPagesAllSweep') });

let world;
test.beforeAll(async () => {
  test.setTimeout(120_000);
  world = await openWorld();
});
test.afterAll(async () => {
  await world?.close();
});

const PLANS = process.env.SWEEP_PLAN ? process.env.SWEEP_PLAN.split(',') : ['free', 't1', 't2', 't3'];
for (const plan of PLANS) {
  test(`a ${plan} business opens every page, tab and sub-page of the console without an error`, async ({ page }) => {
    test.setTimeout(900_000);
    const { tenant, owner } = await world.shop({ plan: plan === 'free' ? undefined : plan });
    const repos = bindTenant(world.app.platform, tenant);
    const product = await world.product(tenant, 'Sweep kurta');
    const category = await repos.categories.save(null, { name: 'Sweep kitchen', visible: true, position: 1 });
    const mediaId = String(17_900_000_000_000_000n + BigInt(Math.floor(Math.random() * 1e9)));
    await repos.reels.save(mediaId, { headline: 'Sweep reel', keywords: 'LINK', productIds: [product.id], active: 'on', caption: 'Sweep reel', thumbnail_url: '' });
    const [row] = await world.app.db.platform.query('SELECT id FROM reels WHERE tenant_id = $1 AND ig_media_id = $2', [tenant.id, mediaId]);
    const paths = pathsFor(plan, { product: product.id, category: category.id, page: row.id });
    const report = await sweepConsole(page, world, owner, paths);
    expect(report.length).toBe(paths.length * 3);
    expect(failures(report)).toEqual([]);
  });
}
