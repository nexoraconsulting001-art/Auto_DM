// PAGE-SWEEP-2026-12-14: the Platform Console's business list and business page (GET /tenants, GET /tenants/:id) answered 404,
// so /apps, /billing, /businesses, /flags, /impersonation, /observability and /businesses/<id> fell back to the onboarding and
// health lists ("This server does not send the full business details yet"). Root cause: platform.businesses and
// platform.business were declared in the platform contract (src/contracts/api/platform.js, Phase 1) and called by the console,
// but no module ever mounted them; only create, pause, resume, Meta access and the import retry were built. Now
// src/modules/platform-console/businesses.js answers both, read-only, behind the contract's platform roles, with the business's
// id, slug, name, plan, status, created time, sign-up hold and counts: nothing about its owner or its shoppers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PLATFORM_ROUTES } from '../../../shared/api-client/platform-routes.js';
import { addBusiness, consoleUser, hit, CONSOLE_HOST, need, onConsole, startWorld } from '../../p0/spec-p0/support.js';

test('the route table still asks for a platform role on both reads', () => {
  for (const id of ['platform.businesses', 'platform.business']) {
    assert.deepEqual([...PLATFORM_ROUTES[id].platformRoles].sort(), ['onboarding', 'super_admin', 'support'], id);
    assert.equal(PLATFORM_ROUTES[id].public, undefined, id);
  }
});

test('GET /tenants lists every business newest first, a page at a time, with no personal data', async (t) => {
  const app = await startWorld(t);
  const a = await addBusiness(app, { slug: 'alpha-sweep', name: 'Alpha Sweep', plan: 'free' });
  const b = await addBusiness(app, { slug: 'beta-sweep', name: 'Beta Sweep', plan: 't3' });
  await app.db.platform.query('UPDATE tenants SET signup_held = true WHERE id = $1', [a.tenant.id]);
  const operator = await consoleUser(app);

  const first = need(await onConsole(app, operator, '/tenants?limit=1'), 200, 'List').json();
  assert.equal(first.items.length, 1);
  assert.equal(first.items[0].id, b.tenant.id, 'newest first');
  assert.ok(first.nextCursor, 'there is a next page');
  const all = need(await onConsole(app, operator, '/tenants?limit=100'), 200, 'List all').json();
  const alpha = all.items.find((item) => item.id === a.tenant.id);
  assert.deepEqual(Object.keys(alpha).sort(), ['createdAt', 'held', 'id', 'name', 'plan', 'slug', 'status']);
  assert.equal(alpha.slug, 'alpha-sweep');
  assert.equal(alpha.plan, 'free');
  assert.equal(alpha.held, true);
  assert.equal(all.items.find((item) => item.id === b.tenant.id).held, false);
  assert.ok(alpha.createdAt);
  const second = need(await onConsole(app, operator, `/tenants?limit=1&cursor=${first.nextCursor}`), 200, 'Next page').json();
  assert.notEqual(second.items[0].id, first.items[0].id);
  assert.doesNotMatch(JSON.stringify(all), new RegExp(`${a.owner.phone}|${b.owner.phone}`), 'no owner phone');
});

test('GET /tenants/:id is the business page: details, hold and counts; an unknown id is a 404', async (t) => {
  const app = await startWorld(t);
  const shop = await addBusiness(app, { slug: 'gamma-sweep', name: 'Gamma Sweep', plan: 't2' });
  await shop.repos.products.create({ name: 'Mug', price: '99', active: 'on' });
  await shop.repos.products.create({ name: 'Plate', price: '199', active: 'on' });
  const operator = await consoleUser(app, 'onboarding');

  const detail = need(await onConsole(app, operator, `/tenants/${shop.tenant.id}`), 200, 'Detail').json();
  assert.equal(detail.id, shop.tenant.id);
  assert.equal(detail.slug, 'gamma-sweep');
  assert.equal(detail.plan, 't2');
  assert.equal(detail.held, false);
  assert.equal(detail.paused, false);
  assert.equal(detail.breaker, 'closed');
  assert.deepEqual(detail.counts, { team: 1, products: 2, reels: 0, automations: 0 });
  assert.doesNotMatch(JSON.stringify(detail), new RegExp(shop.owner.phone), 'no owner phone');

  assert.equal((await onConsole(app, operator, '/tenants/999999')).status, 404);
  assert.equal((await onConsole(app, operator, '/tenants/not-a-number')).status, 404);
});

test('pausing answers the same business page, hold and counts included', async (t) => {
  const app = await startWorld(t);
  const shop = await addBusiness(app, { slug: 'delta-sweep', name: 'Delta Sweep', plan: 't1' });
  const operator = await consoleUser(app);
  const paused = need(await onConsole(app, operator, `/tenants/${shop.tenant.id}/pause`, { method: 'POST', body: { reason: 'Sweep check' } }), 200, 'Pause').json();
  assert.equal(paused.paused, true);
  assert.equal(paused.held, false);
  assert.deepEqual(paused.counts, { team: 1, products: 0, reels: 0, automations: 0 });
  assert.equal(need(await onConsole(app, operator, `/tenants/${shop.tenant.id}`), 200, 'Detail').json().paused, true);
});

test('only Bhava\'s team reads them: signed out is refused, and a role the route table leaves out is refused', async (t) => {
  const app = await startWorld(t);
  const shop = await addBusiness(app, { slug: 'eps-sweep', name: 'Eps Sweep' });
  for (const path of ['/tenants', `/tenants/${shop.tenant.id}`]) assert.equal((await hit(app, path, { host: CONSOLE_HOST })).status, 401, path);
  const worker = await consoleUser(app, 'service_operator');
  for (const path of ['/tenants', `/tenants/${shop.tenant.id}`]) assert.equal((await onConsole(app, worker, path)).status, 403, path);
});
