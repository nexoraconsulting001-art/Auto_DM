// A page-load sweep of the owner console for one plan (HOME-FREE-PLAN-2026-12-14): signs in the owner of a new business on
// `plan` (free, t1, t2, t3, ...), opens each console path once by a full load and once by moving to it inside the app (as the
// menu does, so what earlier pages left in the query cache is in play), and reports every page that shows an error and every
// API call that failed on the way. Plain Playwright page calls with no expect(), so a spec asserts on the result and a
// follow-up sweep (other plans, buyer pages, the Platform Console) reuses it as it is.
//
//   const { owner } = await world.shop({ plan });            // the Phase 5 console world (openWorld)
//   const report = await sweepConsole(page, world, owner, CONSOLE_PATHS.free);
//   expect(failures(report)).toEqual([]);
//
// Or run the spec for any plan without code: SWEEP_PLAN=t3 SWEEP_PATHS=/,/orders e2e/p7/console/plan-pages.spec.js.
import { signInWithCode } from './support.js';

/** The console paths (under /admin) a business on each plan reaches from its menu and the Settings page. */
const SHARED_TOP = Object.freeze(['/', '/setup', '/reels', '/automations', '/inbox', '/activity']);
const SHARED_END = Object.freeze([
  '/analytics', '/analytics/content', '/analytics/stories', '/analytics/audience', '/analytics/top', '/analytics/funnels', '/analytics/sources',
  '/traffic', '/reports', '/reach-guard', '/account-health',
  '/settings', '/connect', '/settings/account', '/settings/team', '/notifications', '/brand-kit', '/compliance', '/audit-log',
  '/referrals', '/billing',
]);
const CATALOG = Object.freeze(['/catalog', '/categories', '/creator-page']);
export const CONSOLE_PATHS = Object.freeze({
  free: Object.freeze([...SHARED_TOP, ...CATALOG, ...SHARED_END]),
  t1: Object.freeze([...SHARED_TOP, ...CATALOG, ...SHARED_END]),
  t2: Object.freeze([...SHARED_TOP, ...CATALOG, '/pages', '/leads', '/look', ...SHARED_END]),
  t3: Object.freeze([...SHARED_TOP, ...CATALOG, '/pages', '/leads', '/look', '/orders', '/returns', '/inventory', '/coupons', '/reviews', '/customers', '/payments', '/store-settings', ...SHARED_END]),
});

/** What the console shows when a screen threw (App.jsx ScreenBoundary) or a card's query failed (design ErrorState). */
const BROKEN_PAGE = /This page didn’t load|Something went wrong on this page/;

/** Moves to `to` inside the app, as a menu link does: no reload, so the query cache stays. */
const moveInApp = (page, to) => page.evaluate((path) => {
  window.history.pushState({}, '', path);
  window.dispatchEvent(new PopStateEvent('popstate'));
}, to);

/**
 * Signs `owner` in and visits every path. Returns [{ path, how, broken, alerts, errors, calls }] where `broken` is the
 * screen-level error page, `alerts` the text of each card's error state, `errors` script errors and `calls` the API calls that
 * answered 4xx/5xx (method, path, status, code, reason): never bodies, so nothing personal is kept.
 */
export async function sweepConsole(page, world, owner, paths, { settleMs = 600 } = {}) {
  let current = null;
  page.on('pageerror', (error) => current?.errors.push(error.message));
  page.on('response', async (response) => {
    const url = new URL(response.url());
    if (!url.pathname.startsWith('/api/') || response.status() < 400 || !current) return;
    const entry = { method: response.request().method(), path: url.pathname, status: response.status(), code: '', reason: '' };
    current.calls.push(entry);
    try {
      const body = await response.json();
      entry.code = String(body?.error?.code ?? body?.code ?? '');
      entry.reason = String(body?.error?.reason ?? body?.reason ?? '');
    } catch { /* not JSON */ }
  });

  const report = [];
  async function visit(path, how) {
    current = { path, how, broken: false, alerts: [], errors: [], calls: [] };
    if (how === 'load') await page.goto(world.signInUrl(`/admin${path === '/' ? '' : path}`));
    else await moveInApp(page, `/admin${path === '/' ? '' : path}`);
    await page.waitForLoadState('networkidle').catch(() => {});
    await page.waitForTimeout(settleMs);
    const main = page.locator('main');
    current.broken = BROKEN_PAGE.test(await main.innerText().catch(() => ''));
    current.alerts = await main.getByRole('alert').allInnerTexts().catch(() => []);
    report.push(current);
    current = null;
  }

  await signInWithCode(page, world, owner.phone, { url: world.signInUrl('/admin') });
  for (const path of paths) await visit(path, 'load');
  // In-app moves in menu order, then back again, so every page follows a page that ran before it.
  for (const path of [...paths, ...[...paths].reverse()]) await visit(path, 'in-app');
  return report;
}

/** The visits that went wrong, one line each, for an expect(...).toEqual([]). */
export function failures(report) {
  return report
    .filter((visit) => visit.broken || visit.alerts.length || visit.errors.length || visit.calls.length)
    .map((visit) => [
      `${visit.how} ${visit.path}:`,
      visit.broken ? 'error page' : '',
      ...visit.alerts.map((text) => `alert "${text.replace(/\s+/g, ' ').slice(0, 120)}"`),
      ...visit.errors.map((message) => `script error ${message}`),
      ...visit.calls.map((call) => `${call.method} ${call.path} ${call.status} ${call.code} ${call.reason}`.trim()),
    ].filter(Boolean).join(' '));
}
