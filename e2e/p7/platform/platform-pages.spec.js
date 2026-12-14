// Platform Console page-load sweep: a super admin opens every menu page (including Sign-up and Beta requests) and every page that
// carries a business id, once by a full load and once by moving inside the app (forward, then back), the way the owner console
// sweep does (e2e/p7/console/sweep.js). Fails on an error page, a card error, a script error, a request outside the platform host
// or any call that answers 4xx/5xx. The real app and its database; nothing mocked, nothing leaves this machine.
import { test, expect } from '@playwright/test';
import { HOST, openConsoleWorld, ownWorker, shopOn, signedIn } from './support.js';

test.use({ viewport: { width: 1366, height: 900 }, actionTimeout: 60_000, navigationTimeout: 90_000, ...ownWorker('P7PlatformPagesSweep') });

const BROKEN = /This page didn’t load|Something went wrong on this page|We couldn’t open the console|We couldn’t find that page|Your role doesn’t include this/;
const MENU = ['/apps', '/audit', '/billing', '/businesses', '/exports', '/feedback', '/flags', '/golive', '/health', '/impersonation', '/observability', '/onboarding', '/services', '/signup', '/signup/beta', '/switches'];
const SUB = (id) => ['/billing/settings', '/businesses/new', `/businesses/${id}`, `/billing/${id}`, `/health/${id}`, `/observability/${id}`, `/onboarding/${id}`];

let world;
let shop;
test.beforeAll(async () => {
  test.setTimeout(900_000);
  world = await openConsoleWorld();
  shop = await shopOn(world, 't3');
});
test.afterAll(async () => {
  await world?.close();
});

test('a super admin opens every Platform Console page without an error', async ({ page, context }) => {
  test.setTimeout(900_000);
  const paths = [...MENU, ...SUB(shop.tenantId)];
  const operator = await world.operator('super_admin');
  await signedIn(context, world, operator);

  let current = null;
  const origin = `http://${HOST}:${world.port}`;
  page.on('pageerror', (error) => current?.errors.push(error.message));
  page.on('request', (request) => {
    const url = request.url();
    if (current && !url.startsWith(origin) && !url.startsWith('data:') && !url.startsWith('blob:') && !(request.resourceType() === 'image' && url.startsWith('https:'))) current.errors.push(`outside request ${url}`);
  });
  page.on('response', async (response) => {
    const url = new URL(response.url());
    if (!current || url.origin !== origin || response.status() < 400 || response.request().resourceType() === 'document') return;
    const entry = `${response.request().method()} ${url.pathname} ${response.status()}`;
    let more = '';
    try {
      const body = await response.json();
      more = ` ${body?.code ?? body?.error?.code ?? ''} ${body?.reason ?? body?.error?.reason ?? body?.error ?? ''}`;
    } catch { /* not JSON */ }
    current.calls.push(`${entry}${more}`.trim());
  });

  const moveInApp = (to) => page.evaluate((p) => { window.history.pushState({}, '', p); window.dispatchEvent(new PopStateEvent('popstate')); }, to);
  const report = [];
  async function go(path, how) {
    current = { path, how, broken: false, alerts: [], errors: [], calls: [] };
    if (how === 'load') await page.goto(world.consoleUrl(path));
    else await moveInApp(`/console${path}`);
    await page.waitForLoadState('networkidle').catch(() => {});
    await page.waitForTimeout(600);
    const main = page.locator('main').first();
    const text = await (await main.count() ? main : page.locator('body')).innerText().catch(() => '');
    current.broken = BROKEN.exec(text)?.[0] ?? false;
    current.alerts = await page.getByRole('alert').allInnerTexts().catch(() => []);
    current.text = text.replace(/\s+/g, ' ').slice(0, 100);
    report.push(current);
    current = null;
  }

  for (const path of paths) await go(path, 'load');
  for (const path of [...paths, ...[...paths].reverse()]) await go(path, 'in-app');
  const bad = report.filter((v) => v.broken || v.alerts.length || v.errors.length || v.calls.length).map((v) => [
    `${v.how} ${v.path}:`,
    v.broken ? `page says "${v.broken}"` : '',
    ...v.alerts.map((a) => `alert "${a.replace(/\s+/g, ' ').slice(0, 120)}"`),
    ...v.errors.map((e) => `script/outside ${e}`),
    ...v.calls,
  ].filter(Boolean).join(' '));
  console.log(`PLATFORM first lines:\n${report.filter((v) => v.how === 'load').map((v) => `${v.path} :: ${v.text}`).join('\n')}`);
  expect(report.length).toBe(paths.length * 3);
  expect(bad).toEqual([]);
});
