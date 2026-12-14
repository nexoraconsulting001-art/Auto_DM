// Shared by the Phase 5 console browser tests (sign-in, the team, devices, notifications, your account): the real API on
// the built-in database, with Bhava's own WhatsApp number and Google sign-in for sellers on their simulators, on the
// smallest phone the console is built for. Needs a console build (npm run build:console). Nothing here leaves this machine.
//
// Two addresses: the sign-in host (PLATFORM_APP_HOST), which belongs to no business, at app.bhava.localhost (Chromium
// sends *.localhost to loopback itself, and Google's simulator takes it as a redirect address); and the default
// business's own address at 127.0.0.1.
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { expect } from '@playwright/test';

// The app runs inside Playwright's worker, whose module loader fails on sharp's first import(). Loading it once with
// plain require first puts it in the cache the app's import() then reads; so everything that reaches the app is
// imported below, after it.
createRequire(import.meta.url)('sharp');

const { accountsApp, sellerCodeFor, typedAccount, otherBusiness, codeSignIn, call, testDevice } = await import('../../../test/p5/accounts/support.js');
const { createGoogle } = await import('../../../tools/sim/google/index.mjs');
const { bindTenant } = await import('../../../src/repos/index.js');
export const { PHONE, SERVER_FAULT, expectHealthy, json, seriousFindings, sideways, toast } = await import('../../p2/console/support.js');

export const APP_HOST = 'app.bhava.localhost';
const SELLER_GOOGLE = 'sim-seller-google-client';

/** A launch option of its own gives a spec file a worker of its own, so the require above runs before anything else tried to import sharp. */
export const ownWorker = (name) => ({ launchOptions: { args: ['--proxy-server=http://127.0.0.1:9', `--disable-features=${name}`] } });

/** A new Indian mobile, as an account holds it (ten digits). Starts 7 or 8, so it never meets the test owner's number. */
export const newPhone = () => `${7 + crypto.randomInt(0, 2)}${String(crypto.randomInt(0, 1e9)).padStart(9, '0')}`;
export const unique = () => crypto.randomBytes(3).toString('hex');

/**
 * The app with its simulators. `passwordLogin` is the PASSWORD_LOGIN setting: off by default here, as everywhere but
 * tests and local runs. `overrides` are more app settings (a spec that needs businesses on their own addresses sets platformDomain).
 */
export async function openWorld({ passwordLogin = false, overrides = {} } = {}) {
  const google = createGoogle({ sellerClientId: SELLER_GOOGLE });
  await google.start();
  let app;
  try {
    app = await accountsApp({
      overrides: {
        platformAppHost: APP_HOST,
        passwordLogin,
        sellerGoogleClientId: SELLER_GOOGLE,
        sellerGoogleClientSecret: 'sim-seller-google-secret',
        googleKeysBaseUrl: google.url,
        idTokenKeyRefetchMs: 0,
        ...overrides,
      },
    });
  } catch (err) {
    await google.close();
    throw err;
  }

  const world = {
    app,
    google,
    /** A page on the sign-in host. */
    signInUrl: (path = '/admin') => `http://${APP_HOST}:${app.port}${path}`,
    /** A page on the default business's own address. */
    shopUrl: (path = '/admin') => `http://127.0.0.1:${app.port}${path}`,

    /** Lets earlier codes and limits go, so a number can be sent a code again at once (one browser address sends them all). */
    async freshCodes() {
      await app.db.platform.query(`UPDATE seller_login_codes SET created_at = created_at - interval '31 seconds'`);
      await app.db.platform.query('DELETE FROM rate_limit_hits');
    },

    /** The newest code Bhava's WhatsApp number sent to this phone (ten digits or E.164). */
    code: (phone) => sellerCodeFor(app.whatsapp, phone),
    /** How many messages Bhava's number has sent so far. */
    sentCount: async () => (await app.whatsapp.get('/sent')).sent.length,

    /** A new business with nobody in it yet. */
    business: (name = `Shop ${unique()}`) => otherBusiness(app, name),

    /**
     * Someone with an account in `tenant` (typed in by an owner, proved by their first code sign-in). Returns
     * { phone, userId } with the phone as ten digits.
     */
    async person(tenant, { role = 'owner', permissions = [], name = 'Asha Rao', phone = newPhone() } = {}) {
      const userId = await typedAccount(app, tenant, { name, phone, role, permissions });
      return { phone, userId, name };
    },

    /**
     * A business with its owner: { tenant, owner }. A new business is on Free; `plan` puts it on another (the menu and the pages
     * follow the plan since MENU-CLEANUP-2026-12-14: Orders is Store's, t3).
     */
    async shop({ name, ownerName = 'Asha Rao', plan } = {}) {
      const tenant = await world.business(name);
      if (plan) await app.db.platform.query('UPDATE tenants SET plan = $2 WHERE id = $1', [tenant.id, plan]);
      return { tenant, owner: await world.person(tenant, { role: 'owner', name: ownerName }) };
    },

    /** Products of a business, made straight through its repos. */
    product: (tenant, name) => bindTenant(app.platform, tenant).products.create({ name, price: '100', stock: '', active: 'on' }),

    /** The owner app's session for `phone` (bearer, on the sign-in host): `send(method, path, body)` calls /api/v1 as them. */
    async appSession(phone, { tenantId } = {}) {
      await world.freshCodes();
      const s = await codeSignIn(app, { phone, transport: 'bearer', device: testDevice('Pixel 8'), tenantId, host: APP_HOST });
      s.send = (method, path, body) => call(app, `/api/v1${path}`, { method, body, host: APP_HOST, headers: s.auth });
      return s;
    },

    /** Makes every session's last sign-in or re-auth too old to count, so changes marked fresh ask for a code first. */
    stale: () => watched(app, 'world.stale', () => app.db.platform.query(`UPDATE sessions SET fresh_until = now() - interval '1 minute'`)),

    /** A statement of the test's own on db.platform (rows), reported as watched() says when it is slow. */
    query: (sql, params = []) => watched(app, 'world.query', () => app.db.platform.query(sql, params)),

    /** One in-app notification for one account, as ctx.notify hands it out. `link` replaces the kind's own (emit's link). */
    async notify(tenant, userId, event, { key = unique(), data = {}, link } = {}) {
      await app.ctx.notify.emit({ event, tenantId: tenant.id, audience: { userId }, key, data, ...(link ? { link } : {}), channels: ['inapp'] });
      await app.ctx.notify.drain();
    },

    async close() {
      await app.close();
      await google.close();
    },
  };
  return world;
}

const SLOW_STATEMENT_MS = 15_000;

/**
 * Runs one of the test's own statements and, when it has not answered within SLOW_STATEMENT_MS, prints once what it is
 * waiting for (R12-E2E-7: the team test sat on a statement after the invite until its 60 s ran out, on CI only): this app's
 * pool connections (all in use and statements queued, or not) and, on Postgres, every test database's sessions that are
 * in a transaction or waiting, with what blocks them. It changes nothing: the statement goes on and its answer is returned.
 */
async function watched(app, label, run) {
  const work = run();
  let timer;
  const slow = new Promise((resolve) => {
    timer = setTimeout(() => resolve(true), SLOW_STATEMENT_MS);
  });
  const late = await Promise.race([work.then(() => false, () => false), slow]);
  clearTimeout(timer);
  if (late) await reportWait(app, label).catch((err) => console.log(`${label}: slow, and the wait report failed: ${err.message}`));
  return work;
}

async function reportWait(app, label) {
  const lines = [`${label}: no answer after ${SLOW_STATEMENT_MS / 1000} s; pool connections ${JSON.stringify(app.db.connections?.() ?? null)}`];
  if (process.env.TEST_DATABASE_URL) {
    const { default: pg } = await import('pg');
    // A connection of its own, outside the app's pools, so it is not stuck behind what it reports.
    const client = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL, connectionTimeoutMillis: 5000 });
    client.on('error', () => {});
    await client.connect();
    try {
      const { rows } = await client.query(
        `SELECT pid, datname, usename, state, wait_event_type, wait_event, pg_blocking_pids(pid) AS blocked_by,
                round(extract(epoch FROM now() - xact_start)) AS xact_s, left(regexp_replace(query, '\\s+', ' ', 'g'), 160) AS query
         FROM pg_stat_activity WHERE datname LIKE 't\\_%' AND pid <> pg_backend_pid() AND (xact_start IS NOT NULL OR wait_event_type = 'Lock')
         ORDER BY xact_start NULLS LAST`,
      );
      lines.push(...rows.map((r) => JSON.stringify(r)));
    } finally {
      await client.end();
    }
  }
  console.log(lines.join('\n'));
}

/**
 * Signs in on the console's own sign-in page with a WhatsApp code from Bhava's number, as a seller does, and waits for
 * the console to open. `url` is where the browser starts (a deep link stays where it is).
 */
export async function signInWithCode(page, world, phone, { url = world.signInUrl('/admin') } = {}) {
  await world.freshCodes();
  await page.goto(url);
  await page.getByLabel('WhatsApp number').fill(phone);
  const before = await world.sentCount();
  await page.getByRole('button', { name: 'Send code on WhatsApp' }).click();
  await expect(page.getByLabel('6-digit code')).toBeVisible();
  await expect.poll(world.sentCount).toBeGreaterThan(before);
  await page.getByLabel('6-digit code').fill(await world.code(phone));
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('navigation', { name: 'Main' }).first()).toBeAttached({ timeout: 20_000 });
}

/** Answers the "Confirm it's you" sheet with the re-auth code Bhava's number just sent. */
export async function confirmItsYou(page, world, phone) {
  const sheet = page.getByRole('dialog', { name: 'Confirm it’s you' });
  await expect(sheet.getByLabel('Code from WhatsApp')).toBeVisible();
  await sheet.getByLabel('Code from WhatsApp').fill(await world.code(phone));
  await sheet.getByRole('button', { name: 'Confirm' }).click();
  await expect(sheet).toBeHidden();
}

/** The panel (a titled card) with this heading. */
export const panel = (page, name) => page.locator('section').filter({ has: page.getByRole('heading', { name, exact: true }) });

/** Requests to anywhere but this server and its simulators, and script errors: what would mean the page isn't healthy. */
export function watch(page) {
  const problems = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (!['127.0.0.1', 'localhost'].includes(url.hostname) && !url.hostname.endsWith('.localhost') && !['data:', 'blob:'].includes(url.protocol)) problems.push(`outside request: ${url.origin}`);
  });
  page.on('pageerror', (error) => problems.push(`script error: ${error.message}`));
  return problems;
}
