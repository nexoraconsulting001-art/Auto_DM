// Every console page a brand-new business reaches from its menu and the Settings page loads without the error page, card
// errors, script errors or failed API calls: by a full load, and by moving there inside the app after other pages ran
// (HOME-FREE-PLAN-2026-12-14: Home, Setup checklist and Settings broke on a new Free business after the seller had opened
// one of the others, because two endpoints shared one query key). The real app on the built-in database, nothing mocked.
//
// Free by default. Another plan or other paths without code: SWEEP_PLAN=t3 SWEEP_PATHS=/,/orders (sweep.js CONSOLE_PATHS).
import { test, expect } from '@playwright/test';
import { openWorld, ownWorker } from './support.js';
import { CONSOLE_PATHS, failures, sweepConsole } from './sweep.js';

const PLAN = process.env.SWEEP_PLAN || 'free';
const PATHS = process.env.SWEEP_PATHS ? process.env.SWEEP_PATHS.split(',') : CONSOLE_PATHS[PLAN];

test.use({ viewport: { width: 1366, height: 900 }, ...ownWorker('PlanPagesSweep') });

let world;
test.beforeAll(async () => {
  test.setTimeout(120_000);
  world = await openWorld();
});
test.afterAll(async () => {
  await world?.close();
});

test(`a new ${PLAN} business opens every page of its menu without an error`, async ({ page }) => {
  test.setTimeout(PATHS.length * 3 * 8_000 + 60_000);
  const { owner } = await world.shop({ plan: PLAN === 'free' ? undefined : PLAN });
  const report = await sweepConsole(page, world, owner, PATHS);
  expect(report.length).toBe(PATHS.length * 3);
  expect(failures(report)).toEqual([]);
});
