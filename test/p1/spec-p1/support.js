// Shared by the Phase 1 spec tests. They are written from the PRD and the contract only, and look at the product from
// the outside: HTTP, the database tables in the contract, and the Meta simulator's record of what it was sent.
//
// The clock. The app reads both Date.now() and the database's now(), and neither can be frozen from outside on every
// database, so "time passes" is done the other way round: travel(ms) makes everything already stored ms older. A "just
// outside" case sits a second past its edge, because the seconds a test takes only push it further out. A "just inside"
// case keeps INSIDE_MS in hand so the time the worker takes can't carry it over the edge.
import '../../../tools/net-guard.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import { before } from 'node:test';
import { COMPLIANCE_LIMITS } from '../../../src/contracts/compliance.js';
import { DRAIN_QUEUE } from '../../../src/modules/compliance/send.js';
import { config as baseConfig } from '../../../src/config.js';
import { platformRouteList, routeList } from '../../../src/contracts/api/index.js';
import { createInstagram } from '../../../src/instagram.js';
import { endBackgrounds } from '../../../src/platform/background.js';
import { createPlatform } from '../../../src/platform/index.js';
import { createSecrets } from '../../../src/platform/secrets.js';
import { createRepos } from '../../../src/repos/index.js';
import { createApp } from '../../../src/server.js';
import { withTenant } from '../../../src/tenancy.js';
import { registerJobs } from '../../../src/worker.js';
import { DEFAULT_SCOPES, createMeta, hubSignature, signedRequest } from '../../../tools/sim/meta/index.mjs';
import { TEST_DATA_KEY, closeBeforeDrop, openTestDb } from '../../helpers.js';
import { NEUTRAL, addBusiness, api, hit, need, pause, signIn } from '../../p0/spec-p0/support.js';

export { COMPLIANCE_LIMITS, REASON_CODES } from '../../../src/contracts/compliance.js';
export { CONSOLE_HOST, NEUTRAL, addBusiness, addStaff, api, asAppRole, captureLogs, consoleUser, findAppRole, hit, need, nextPhone, onConsole, pause, signIn, signInCookie, waitFor } from '../../p0/spec-p0/support.js';
export { hubSignature, signedRequest };

export const SECOND = 1000;
export const MINUTE = 60 * SECOND;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

/** How much of a window a "just inside" case keeps in hand. */
export const INSIDE_MS = 30 * SECOND;
/** How far past its edge a "just outside" case sits. */
export const OUTSIDE_MS = SECOND;
/** PRD 4.12: every worker applies every switch within 5 s. */
export const SWITCH_LAG_MS = 5_200;

/**
 * For a test that is not about pacing but needs hundreds of sends in a few real seconds: the hourly private-reply bucket (PRD 4.3,
 * about one send per 6 s after a burst of 10) would let only a handful out. Every other rule of the gate stays as it is.
 */
export const UNPACED = Object.freeze({ complianceLimits: { privateRepliesPerHour: 1_000_000 } });

export const APP_SECRET = 'spec-app-secret';
export const FB_APP_SECRET = 'spec-fb-app-secret';
export const VERIFY_TOKEN = 'spec-verify-token';
export const IG_APP_ID = 'sim-app';
export const FB_APP_ID = 'sim-fb-app';

export const SCOPES = Object.freeze({
  basic: 'instagram_business_basic',
  messages: 'instagram_business_manage_messages',
  comments: 'instagram_business_manage_comments',
  insights: 'instagram_business_manage_insights',
});

const ALL_FIELDS = ['comments', 'messages', 'messaging_postbacks', 'mentions'];
/** Every table whose stored times make up "now" for the engine. Sessions and logins stay out, so sign-ins survive travel. */
const CLOCK_TABLES = ['inbound_events', 'inbound_unrouted', 'outbound_jobs', 'inbox_threads', 'inbox_messages', 'needs_human_items', 'cap_claims', 'opt_outs', 'breakers', 'account_rate_state', 'send_budgets', 'ig_accounts', 'fb_pages', 'automations', 'automation_triggers', 'message_templates', 'template_variants', 'tester_codes', 'testers', 'token_alerts', 'link_taps', 'link_checks', 'measurement_ids', 'jobs', 'compliance_settings', 'alerts', 'data_deletion_requests', 'fb_post_links', 'platform_switches', 'tenant_words', 'events', 'compliance_events', 'audit_log'];
const INSERT_ONLY = new Set(['compliance_events', 'audit_log']);

let serial = 0;
export const unique = () => `${++serial}${crypto.randomBytes(2).toString('hex')}`;
const numericId = (base) => String(base + BigInt(++serial) * 1000n + BigInt(crypto.randomInt(999)));

const freePort = () => new Promise((resolve, reject) => {
  const probe = net.createServer();
  probe.once('error', reject);
  probe.listen(0, '127.0.0.1', () => {
    const { port } = probe.address();
    probe.close(() => resolve(port));
  });
});

// ---- what a seller's website answers ----

/**
 * The contract has no way to give the link checker a fake internet, and net-guard refuses the real one. So a fetch() of a
 * registered address is answered here. A link checker that doesn't use global fetch needs a seam of its own.
 */
const sites = new Map();
let realFetch = null;

export function fakeSite(url, { status = 200, location, delayMs = 0 } = {}) {
  sites.set(url, { status, location, delayMs });
}

function installFakeInternet() {
  if (realFetch) return;
  realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : input?.url ?? String(input);
    const site = sites.get(url);
    if (!site) return realFetch(input, init);
    if (site.delayMs) await pause(site.delayMs);
    const redirected = site.status >= 300 && site.status < 400;
    if (redirected && (init.redirect ?? 'follow') === 'follow' && site.location) return globalThis.fetch(site.location, init);
    return new Response(redirected || (init.method ?? 'GET') === 'HEAD' ? null : '<!doctype html><title>Shop</title>', { status: site.status, headers: site.location ? { location: site.location } : {} });
  };
}

// ---- a world: the app, its worker, its database and the Meta simulator ----

/** A proxy in front of the simulator, so a test can act at the moment a Graph call is in flight. */
async function startGraphProxy(targetPort) {
  const hooks = [];
  const server = http.createServer(async (rq, rs) => {
    const chunks = [];
    for await (const chunk of rq) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const hook = hooks.find((h) => h.pattern.test(rq.url));
    if (hook) {
      hooks.splice(hooks.indexOf(hook), 1);
      await hook.run();
    }
    const upstream = http.request({ agent: false, host: '127.0.0.1', port: targetPort, method: rq.method, path: rq.url, headers: { ...rq.headers, host: `127.0.0.1:${targetPort}` } }, (res) => {
      rs.writeHead(res.statusCode, res.headers);
      res.pipe(rs);
    });
    upstream.on('error', () => rs.destroy());
    upstream.end(body);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${server.address().port}`, hooks, close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }) };
}

/** A db handle that throws on any statement matching `pattern` while state.on is true, in or out of a transaction. */
export function failingDb(db, pattern, state) {
  const guard = (sql) => { if (state.on && pattern.test(sql)) throw new Error('disk full'); };
  const wrap = (h) => ({
    ...h,
    query: (sql, params) => { guard(sql); return h.query(sql, params); },
    exec: (sql) => { guard(sql); return h.exec(sql); },
    tx: (fn, ...rest) => h.tx((t) => fn(wrap(t)), ...rest),
  });
  return { ...wrap(db), platform: wrap(db.platform) };
}

/**
 * A clock the test moves by hand, for the engine only (config.complianceNow, the product's clock seam): it stands still until
 * advance(ms). For a simulation of hours, where travel() (a rewrite of every stored time, ~33 tables) once a simulated minute
 * costs more than the run may take, and where the real seconds each step takes must not count as engine time. Whatever reads
 * the database's now() or Date.now() directly keeps real time, so a world with this clock is for tests that drive the send engine.
 * Meta (the simulator) runs on the same clock: it is frozen at the engine's start and moves only with advance(), which is
 * awaited. Meta's own rules are timed on its clock (750 private replies per rolling hour, the read budget's day, the 7-day
 * reply window); on real time they would see hours of the engine's sends inside the few real minutes the run takes, and
 * refuse the 751st (R20-C09-3).
 */
function manualClock(meta) {
  let at = Date.now();
  return {
    now: () => at,
    start: () => meta.post('/clock', { now: at, freeze: true }),
    async advance(ms) {
      at += ms;
      await meta.post('/clock', { advanceMs: ms });
    },
  };
}

export async function openWorld({ overrides = {}, worker = true, proxy = false, wrapDb, defaultTenant = '', poolSize, clock: manual = false } = {}) {
  installFakeInternet();
  const meta = createMeta({ app: { id: IG_APP_ID, secret: APP_SECRET, verifyToken: VERIFY_TOKEN }, facebookApp: { id: FB_APP_ID, secret: FB_APP_SECRET } });
  const clock = manual ? manualClock(meta) : null;
  await meta.start();
  if (clock) await clock.start();
  const graph = proxy ? await startGraphProxy(meta.port) : null;
  const rawDb = await openTestDb({ poolSize });
  const db = wrapDb ? wrapDb(rawDb) : rawDb;
  const secrets = createSecrets({ dataKey: TEST_DATA_KEY });
  const platform = createRepos(rawDb, { secrets });
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const config = {
    ...baseConfig,
    storageDriver: 'memory',
    queueDriver: 'pg',
    analyticsDriver: 'pg',
    cacheDriver: 'memory',
    queuePollMs: 15,
    defaultTenant,
    platformDomain: NEUTRAL,
    platformHost: '',
    publicBaseUrl: '',
    adminUi: 'console',
    adminPhone: '',
    adminPassword: '',
    sessionSecret: 'spec-session-secret',
    verifyToken: VERIFY_TOKEN,
    appSecret: APP_SECRET,
    igAppId: IG_APP_ID,
    fbAppId: FB_APP_ID,
    fbAppSecret: FB_APP_SECRET,
    graphBaseUrl: graph?.url ?? meta.url,
    igApiBaseUrl: '',
    igDialogBaseUrl: '',
    fbGraphBaseUrl: '',
    fbDialogBaseUrl: '',
    metaCallbackBaseUrl: base,
    metaTimeoutMs: 1500,
    metaLogin: 'instagram',
    facebookPages: true,
    dataKey: TEST_DATA_KEY,
    dryRun: false,
    oneDmPerUser: false,
    backupStorageDriver: '',
    ...(clock ? { complianceNow: clock.now } : {}),
    ...overrides,
  };
  const ig = createInstagram(config);
  const webDrivers = createPlatform(config, { db });
  const app = createApp({ db, ig, config, platform: webDrivers });
  const server = await new Promise((resolve) => {
    const s = app.listen(port, '127.0.0.1', () => resolve(s));
  });
  await meta.post('/app', { webhookUrl: `${base}/webhook`, deauthorizeUrl: `${base}/meta/deauthorize`, deletionUrl: `${base}/meta/deletion` });

  // `running` counts the worker's jobs in their handlers, so travel() can wait until none is writing (see there), as in the p2 world.
  // `tenants` holds the business of each of those jobs (null for none) and `ended` is told when any of them ends, so settle()
  // can wait for a running job without asking the database (R24-C09).
  const gate = { open: worker, waiters: [], running: 0, idle: [], tenants: [], ended: [] };
  const workers = [];
  function addWorker() {
    // A worker reads the files the web server stored (an app build reads the uploaded icon), as on a deployment, where both
    // point at one bucket or folder. The 'memory' driver is one Map per createPlatform(), so the worker uses the server's.
    const drivers = { ...createPlatform(config, { db }), storage: webDrivers.storage };
    const queue = {
      ...drivers.queue,
      work: (name, handler, options) => drivers.queue.work(name, async (job) => {
        while (!gate.open) await new Promise((resolve) => gate.waiters.push(resolve));
        const tenant = job.tenantId ?? null;
        gate.running++;
        gate.tenants.push(tenant);
        try {
          return await handler(job);
        } finally {
          gate.running--;
          gate.tenants.splice(gate.tenants.indexOf(tenant), 1);
          gate.ended.splice(0).forEach((resolve) => resolve());
          if (!gate.running) gate.idle.splice(0).forEach((resolve) => resolve());
        }
      }, options),
    };
    workers.push({ drivers, schedule: registerJobs({ db, platform: { ...drivers, queue }, config, ig }) });
  }
  addWorker();

  /** Runs every periodic job now, whatever its interval, by clearing the marks that say it already ran this interval. */
  async function tick({ only = null } = {}) {
    if (!gate.open) return;
    // Only the send engine's own turn: for a long simulation (hundreds of simulated minutes) that must not run all of the
    // product's ~45 periodic jobs, each a pass over every table they watch, again and again.
    if (only === 'compliance') {
      for (const w of workers) await w.drivers.queue.enqueue(DRAIN_QUEUE, {}, { retryInFlight: true, maxAttempts: 1 });
      return;
    }
    await rawDb.platform.query(`DELETE FROM jobs WHERE dedupe_key LIKE 'every:%' AND status NOT IN ('queued', 'running')`);
    for (const w of workers) await w.schedule();
  }

  // A private reply held back by an empty hourly bucket stays 'queued' with a run_at in the past (the drain just leaves it), so it
  // would count as pending and every settle() would run its whole window. It is not pending until its bucket holds a token again:
  // the bucket's tokens plus what the elapsed time refilled at the full rate (a slowed account refills slower, so this never
  // calls a job waiting that the engine could send).
  // run_at and refilled_at are written on the engine's clock, so the engine's now (config.complianceNow when set), not the
  // database's, says whether they are due.
  // The due jobs are counted per stream (business, channel, account, kind) and each stream's bucket is read once: all of a
  // stream's jobs share one bucket, so the count is the same as weighing each job, without a bucket lookup per queued job
  // (33-40 ms a count with 3,000 queued, on the database the product is waiting for: R12-C09-E2).
  // settle() only asks whether anything is pending, so this is one yes/no: each part is an EXISTS, "or"-ed from the cheapest
  // (a partial index each) to the stream count, and the database stops at the first part that holds (an uncorrelated EXISTS is
  // run only when the "or" reaches it). The answer is the old count's "not zero" exactly, since every part is a count of rows
  // and the sum is zero only when every part is; it no longer groups every queued job while a job is running (R20-C09).
  const budgetSpent = (engineNow) => `(q.kind = 'private_reply' AND EXISTS (SELECT 1 FROM send_budgets b WHERE b.tenant_id = q.tenant_id AND b.channel = q.channel
    AND b.account_id = q.account_id AND b.budget = 'private_reply'
    AND b.tokens + GREATEST(EXTRACT(EPOCH FROM (${engineNow} - b.refilled_at)), 0) * ${(COMPLIANCE_LIMITS.privateRepliesPerHour - Math.floor(COMPLIANCE_LIMITS.privateRepliesPerHour / 60)) / 3600} < 1))`;

  async function pending(tenantId) {
    const params = tenantId ? [tenantId] : [];
    const own = tenantId ? 'AND tenant_id = $1' : '';
    let engineNow = 'now()';
    if (config.complianceNow) {
      params.push(new Date(config.complianceNow()));
      engineNow = `$${params.length}::timestamptz`;
    }
    // An event the engine put off to a later time (an echo that came before its send was recorded, a retry) comes due by itself
    // on a live clock, so it is waited for. On the manual clock no wait can make it due, only advance(): until then it is not pending.
    const deferred = clock ? `AND NOT (status = 'stored' AND COALESCE(lease_until > ${engineNow}, false))` : '';
    const [{ busy }] = await rawDb.platform.query(
      `SELECT EXISTS (SELECT 1 FROM outbound_jobs WHERE status = 'sending' ${own})
            OR EXISTS (SELECT 1 FROM inbound_events WHERE status IN ('stored', 'processing') ${deferred} ${own})
            OR EXISTS (SELECT 1 FROM jobs WHERE (status = 'running' OR (status = 'queued' AND run_at <= now())) ${tenantId ? 'AND (tenant_id = $1 OR tenant_id IS NULL)' : ''})
            OR EXISTS (SELECT 1 FROM (
                 SELECT tenant_id, channel, COALESCE(ig_user_id, fb_page_id, wa_phone_number_id) AS account_id, kind FROM outbound_jobs
                 WHERE status = 'queued' AND run_at <= ${engineNow} ${own} GROUP BY 1, 2, 3, 4
               ) q WHERE NOT ${budgetSpent(engineNow)}) AS busy`,
      params,
    );
    return Boolean(busy);
  }

  async function signature(tenantId) {
    const own = tenantId ? 'WHERE tenant_id = $1' : '';
    const params = tenantId ? [tenantId] : [];
    const [row] = await rawDb.platform.query(
      `SELECT (SELECT count(*) FROM compliance_events ${own}) AS events,
              (SELECT coalesce(string_agg(s, ','), '') FROM (SELECT status || count(*) AS s FROM outbound_jobs ${own} GROUP BY status ORDER BY status) x) AS jobs,
              (SELECT coalesce(string_agg(s, ','), '') FROM (SELECT status || count(*) AS s FROM inbound_events ${own} GROUP BY status ORDER BY status) y) AS inbound`,
      params,
    );
    const { sent } = await meta.get('/sent');
    return `${row.events}|${row.jobs}|${row.inbound}|${sent.length}`;
  }

  /**
   * Runs the worker until nothing more happens: every queue idle, and nothing has changed over the last rounds.
   * `only: 'compliance'` runs the send engine's turn each round instead of every periodic job (see tick), for a long simulation that loops settle().
   * True when it ended quiet (nothing pending and nothing changed over the last rounds), false otherwise: `ms` ran out first,
   * or nothing changed while work was still pending.
   */
  /** Resolves when one of the worker's running jobs ends, or after `ms`, whichever is first. */
  function jobEnded(ms) {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(done, ms);
      gate.ended.push(done);
    });
  }

  async function settle({ tenantId, ms = 8000, roundMs = 1200, only = null } = {}) {
    if (!gate.open) return false;
    const end = Date.now() + ms;
    let last = null;
    let same = 0;
    while (Date.now() < end) {
      await tick({ only });
      const idleBy = Math.min(end, Date.now() + roundMs);
      let idle = false;
      // The poll shares the database with the product (one connection on the built-in database), and with thousands of queued
      // jobs one count takes tens of milliseconds: it waits at least three times as long as the count took, so it never holds
      // more than a quarter of the database's time and never slows the work it is waiting for (R12-C09-E2). A cheap count
      // still polls every 15 ms.
      // While a job of this business (or of none) is in a worker's handler, its row is 'running' and pending() can only say
      // yes, so the poll waits for a job to end instead of asking: during a send turn the count took a quarter of the
      // database's time for answers known in advance (R24-C09). The answer is the same; only the asking stops.
      for (;;) {
        if (Date.now() >= idleBy) break;
        if (gate.tenants.some((t) => !tenantId || t === null || Number(t) === Number(tenantId))) {
          await jobEnded(idleBy - Date.now());
          continue;
        }
        const asked = Date.now();
        if ((idle = !(await pending(tenantId)))) break;
        await pause(Math.max(15, 3 * (Date.now() - asked)));
      }
      await pause(10);
      const now = await signature(tenantId);
      same = now === last ? same + 1 : 0;
      last = now;
      if (same >= 2) return idle;
    }
    return false;
  }

  /** PRD 4.12 lets a worker keep using a switch's old value for 5 s. Wait that out after changing one. */
  const switchLag = () => pause(SWITCH_LAG_MS);

  /**
   * Makes everything already stored `ms` older. `sim` also moves the simulator's clock, for what Meta itself enforces.
   *
   * The app may still be writing these tables when a test travels: work it does after answering (the deletion callback
   * erases the account in one transaction over ~14 of them, in its own order, after Meta has its answer) and the worker's
   * jobs. One transaction that rewrote table after table while such a writer took the same tables in another order
   * deadlocked on Postgres (R19-UI-2, C-49). So: no new job starts while it travels (the worker's gate) and the jobs
   * already running end first, so none opens a transaction partway through; then, holding nothing, it waits table by table
   * for the writers still in flight to commit (a lock that waits for every open writer of that table, released at once:
   * with no lock held while waiting, no cycle can form), which is how the web process's after-answer work is waited for;
   * then one transaction takes every table up front, in one fixed order, before it changes a row, so once it has them no
   * update of its own can wait on anyone. PGlite has one connection, so no other transaction is ever open beside this one:
   * there it neither waits nor shuts the gate.
   */
  async function travel(ms, { sim = false } = {}) {
    const interval = `${Math.round(ms)} milliseconds`;
    const columns = await rawDb.platform.query(
      `SELECT table_name, column_name FROM information_schema.columns
       WHERE table_schema = 'public' AND data_type = 'timestamp with time zone' AND table_name = ANY($1)
       ORDER BY table_name, column_name`,
      [CLOCK_TABLES],
    );
    const byTable = new Map();
    for (const { table_name: table, column_name: column } of columns) byTable.set(table, [...(byTable.get(table) ?? []), column]);
    const tables = [...byTable.keys()];
    const lock = (list) => `LOCK TABLE ${list.map((table) => `"${table}"`).join(', ')} IN SHARE ROW EXCLUSIVE MODE`;
    const beside = rawDb.kind === 'postgres';
    const reopen = beside && gate.open;
    if (beside) gate.open = false;
    try {
      if (beside) {
        while (gate.running) await new Promise((resolve) => gate.idle.push(resolve));
        for (const table of tables) await rawDb.platform.tx((t) => t.exec(lock([table])));
      }
      await rawDb.platform.tx(async (t) => {
        await t.exec(lock(tables));
        for (const [table, list] of byTable) {
          const fix = list.map((c) => `"${c}" = "${c}" - interval '${interval}'`).join(', ');
          if (INSERT_ONLY.has(table)) await t.exec(`ALTER TABLE "${table}" DISABLE TRIGGER USER`);
          await t.exec(`UPDATE "${table}" SET ${fix}`);
          if (INSERT_ONLY.has(table)) await t.exec(`ALTER TABLE "${table}" ENABLE TRIGGER USER`);
        }
      });
    } finally {
      if (reopen) {
        gate.open = true;
        gate.waiters.splice(0).forEach((resolve) => resolve());
      }
    }
    if (sim) await meta.post('/clock', { advanceMs: ms });
  }

  function webhook(payload, { signature: sig = 'good', secret = APP_SECRET, headers = {} } = {}) {
    const raw = typeof payload === 'string' ? payload : JSON.stringify(payload);
    let value;
    if (sig === 'good') value = hubSignature(raw, secret);
    else if (sig === 'bad') value = hubSignature(raw, `${secret}-wrong`);
    else if (sig !== 'none') value = sig;
    return hit(world, '/webhook', { method: 'POST', headers: { 'content-type': 'application/json', ...(value === undefined ? {} : { 'x-hub-signature-256': value }), ...headers }, body: raw });
  }

  const callback = (path, signed) => hit(world, path, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: signed === undefined ? '' : new URLSearchParams({ signed_request: signed }).toString() });

  let closed = false;
  const world = {
    meta, db, rawDb, platform, config, ig, base, port, secrets, server, gate, graph, clock,
    tick, settle, travel, switchLag, webhook, callback, addWorker,
    stopWorker() { gate.open = false; },
    startWorker() { gate.open = true; gate.waiters.splice(0).forEach((resolve) => resolve()); },
    /** Runs fn when the next Graph call whose path matches is in flight, before it reaches Meta. */
    duringGraphCall(pattern, run) {
      assert.ok(graph, 'This world was opened without the Graph proxy');
      graph.hooks.push({ pattern, run });
    },
    fan: (label = 'fan') => {
      const n = unique();
      return { id: numericId(9_100_000_000_000_000n), username: `${label}_${n}_handle` };
    },
    async close() {
      if (closed) return;
      closed = true;
      world.startWorker();
      // As the worker's and the server's drains: the loops stop (the worker's notify poll among them), the worker's jobs in
      // flight finish and the server closes, the batches are written, and only then do the queues and the database close (R15-BG-1).
      await endBackgrounds([webDrivers, ...workers.map((w) => w.drivers)], {
        async between() {
          await Promise.all(workers.map((w) => w.drivers.queue.close()));
          // notify.close() also closes the push connection the worker's notify opened.
          await Promise.all(workers.map((w) => w.schedule.context?.notify?.close?.()));
          await new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); });
        },
      });
      await webDrivers.queue.close();
      await graph?.close();
      await meta.close();
      await rawDb.close();
    },
  };
  return world;
}

/** One world per test file, opened before its first test. Each test makes its own businesses in it. */
export function useWorld(options) {
  let current;
  // Closed by the file's end before its databases are dropped; a file-level after() would run after the drop (R25-CH).
  before(async () => { current = await openWorld(options); closeBeforeDrop(() => current.close()); });
  return new Proxy({}, { get: (_, key) => current?.[key] });
}

/** Ids of every route, seller or platform, whose id or path matches. */
export const routesInclude = (pattern) => [...routeList, ...platformRouteList].filter((r) => pattern.test(`${r.id} ${r.path}`)).map((r) => r.id);

// ---- what a message looks like ----

export const buttonsOf = (sent) => sent.message?.attachment?.payload?.buttons ?? [];
export const textOf = (sent) => sent.message?.text ?? sent.message?.attachment?.payload?.text ?? '';
export const isButtonTemplate = (sent) => sent.message?.attachment?.payload?.template_type === 'button';
export const quickRepliesOf = (sent) => sent.message?.quick_replies ?? [];
/** The one address a shopper would open from this message. */
export const linkOf = (sent) => buttonsOf(sent).find((b) => b.type === 'web_url')?.url ?? /https?:\/\/[^\s]+/.exec(textOf(sent))?.[0] ?? null;
export const tokenOfCall = (call) => call.headers?.authorization?.replace(/^Bearer\s+/i, '') ?? call.query?.access_token ?? call.body?.access_token;

// ---- a business in that world ----

/**
 * Sets up a business with Instagram connected and every release gate passed, unless told otherwise. `impressions` is the
 * account's daily impressions at Meta (the simulator's default is 1): its Business Use Case read budget is 4,800 x impressions.
 */
export async function addShop(world, { plan = 't3', slug, igUserId = numericId(17_841_400_000_000_000n), name, scopes = [...DEFAULT_SCOPES], appRole = true, gates = true, subscribe = true, igConnected = true, impressions } = {}) {
  const n = unique();
  const business = await addBusiness(world, { slug: slug ?? `shop-${n}`, name: name ?? `Shop ${n}`, plan });
  const tenantId = business.tenant.id;
  const siteHost = `${business.slug}-site.example`;
  const site = `https://${siteHost}`;
  await world.rawDb.platform.query(`UPDATE tenants SET status = 'active', website = $2 WHERE id = $1`, [tenantId, site]);
  const settingsRow = async (fields) => {
    await world.rawDb.platform.query('INSERT INTO compliance_settings (tenant_id, subject_salt) VALUES ($1, $2) ON CONFLICT (tenant_id) DO NOTHING', [tenantId, crypto.randomBytes(24).toString('hex')]);
    const names = Object.keys(fields);
    if (names.length) await world.rawDb.platform.query(`UPDATE compliance_settings SET ${names.map((f, i) => `${f} = $${i + 2}`).join(', ')} WHERE tenant_id = $1`, [tenantId, ...names.map((f) => fields[f])]);
  };
  await settingsRow(gates ? { access_level: 'advanced', app_role_ok: true, privacy_url_ok_at: new Date(), deletion_callback_ok_at: new Date(), gate_passed_at: new Date() } : {});

  let igToken = null;
  if (igConnected) {
    ({ token: igToken } = await world.meta.post('/accounts', { igUserId, username: `${business.slug}_ig`, subscribedFields: subscribe ? ALL_FIELDS : [], appRole, scopes, ...(impressions === undefined ? {} : { impressions }) }));
    await world.platform.tenants.linkIgAccount(tenantId, igUserId, `${business.slug}_ig`);
    await business.repos.igAccounts.setToken(igUserId, igToken);
    await world.rawDb.platform.query(
      `UPDATE ig_accounts SET status = 'active', granted_scopes = $3, subscribed_fields = $4, subscribed_at = now(), token_version = 1, token_issued_at = now() - interval '2 days',
         token_expires_at = now() + interval '50 days', next_refresh_at = now() + interval '30 days', connected_at = now() WHERE tenant_id = $1 AND ig_user_id = $2`,
      [tenantId, igUserId, scopes, subscribe ? ALL_FIELDS : []],
    );
  }
  const token = await signIn(world, business);
  const sql = (text, params = []) => world.rawDb.platform.query(text, params);

  const shop = {
    ...business,
    world, tenantId, igUserId, igToken, token, site, siteHost, sql, settingsRow,
    siteUrl: (path = `/p/${unique()}`) => `${site}${path}`,
    api: (path, options = {}) => api(world, business, token, path, options),
    async call(path, status, options = {}, what = `${options.method ?? 'GET'} ${path}`) {
      return need(await api(world, business, token, path, options), status, what).json();
    },
    settle: (options = {}) => world.settle({ tenantId, ...options }),
    hash: (personId, channel = 'instagram') => withTenant(business.tenant, () => world.platform.compliance.subjectHash(channel, String(personId))),

    // Instagram's side
    async reel(fields = {}) {
      const id = fields.id ?? numericId(18_000_000_000_000_000n);
      await world.meta.post('/media', { igUserId, productType: 'REELS', caption: 'A reel', ...fields, id });
      return id;
    },
    post: (fields = {}) => shop.reel({ productType: 'FEED', mediaType: 'IMAGE', caption: 'A post', ...fields }),
    story: (fields = {}) => shop.reel({ productType: 'STORY', mediaType: 'IMAGE', caption: 'A story', ...fields }),

    async comment(mediaId, { from = world.fan(), text = 'price', ...rest } = {}) {
      const out = await world.meta.post('/comments', { igUserId, mediaId, from, text, ...rest });
      if (rest.deliver !== false && !rest.hold && !rest.signature) assert.equal(out.delivery?.status, 200, `The webhook was refused: ${JSON.stringify(out.delivery)}`);
      return { ...out.comment, from, text, mediaId };
    },
    /** The comment exists at Meta and its webhook comes straight here, whatever the account's subscriptions are. */
    async commentDirect(mediaId, { from = world.fan(), text = 'price', ...rest } = {}) {
      const { comment } = await world.meta.post('/comments', { igUserId, mediaId, from, text, ...rest, deliver: false });
      need(await world.webhook(commentPayload(shop, { id: comment.id, mediaId, text, from })), 200, 'The comment webhook');
      return { ...comment, from, text, mediaId };
    },
    /** What Instagram knows of someone who messages: their profile is readable by the business (a messages webhook carries no username, PRD 4.10). */
    async knowPerson(from) {
      if (from?.username) await world.meta.post('/people', { igUserId, id: from.id, username: from.username });
    },
    async dm(from, text, rest = {}) {
      await shop.knowPerson(from);
      return world.meta.post('/messages', { igUserId, from, text, ...rest });
    },
    tap: (from, payload, rest = {}) => world.meta.post('/postbacks', { igUserId, from, payload, ...rest }),
    storyReply: (from, text, storyId, rest = {}) => world.meta.post('/story-replies', { igUserId, from, text, storyId, ...rest }),
    mention: (from, rest = {}) => world.meta.post('/mentions', { igUserId, from, ...rest }),
    ownerReply: (to, text, rest = {}) => world.meta.post('/owner-replies', { igUserId, to, text, ...rest }),
    fault: (spec) => world.meta.fault(spec),
    /** A refusal from Meta on this account's message sends: nothing was delivered. */
    refuseSends: ({ code, status = 400, subcode, times = 1, message = `(#${code}) refused`, after: skip = 0 }) => world.meta.fault({ kind: 'rate_limit', status, times, after: skip, match: { method: 'POST', path: `*/${igUserId}/messages` }, body: { error: { message, type: 'OAuthException', code, ...(subcode ? { error_subcode: subcode } : {}), fbtrace_id: 'spec' } } }),

    // What happened
    async sent(filters = {}) { return (await world.meta.get('/sent', { igUserId, ...filters })).sent; },
    async dms(filters = {}) { return (await shop.sent(filters)).filter((m) => m.kind !== 'public_reply'); },
    async publicReplies(filters = {}) { return (await shop.sent(filters)).filter((m) => m.kind === 'public_reply'); },
    sendCalls: () => world.meta.calls({ method: 'POST', path: `*/${igUserId}/messages` }),
    events: (where = 'true', params = []) => sql(`SELECT * FROM compliance_events WHERE tenant_id = $1 AND (${where}) ORDER BY id`, [tenantId, ...params]),
    jobs: (where = 'true', params = []) => sql(`SELECT * FROM outbound_jobs WHERE tenant_id = $1 AND (${where}) ORDER BY id`, [tenantId, ...params]),
    inbound: (where = 'true', params = []) => sql(`SELECT * FROM inbound_events WHERE tenant_id = $1 AND (${where}) ORDER BY id`, [tenantId, ...params]),
    optOuts: () => sql('SELECT * FROM opt_outs WHERE tenant_id = $1', [tenantId]),
    alerts: (audience = 'owner') => sql('SELECT * FROM alerts WHERE tenant_id = $1 AND audience = $2 ORDER BY id', [tenantId, audience]),
    async account() { return (await sql('SELECT * FROM ig_accounts WHERE tenant_id = $1 AND ig_user_id = $2', [tenantId, igUserId]))[0]; },
    async thread(personId, channel = 'instagram') { return (await sql('SELECT * FROM inbox_threads WHERE tenant_id = $1 AND channel = $2 AND subject_hash = $3', [tenantId, channel, await shop.hash(personId, channel)]))[0]; },
    async needsHuman(status = 'open') { return (await shop.call(`/inbox/needs-human?status=${status}&limit=100`, 200, {}, 'The Needs a human list')).items; },
    async reasons(commentId) { return (commentId ? await shop.events('comment_id = $2', [commentId]) : await shop.events()).map((e) => e.reason).filter(Boolean); },

    // The builder
    automationBody(o = {}) {
      const { mediaId, targetType = 'reel', channel = 'instagram', triggers, variants, body, buttonTitle, fallbackText, ...rest } = o;
      return {
        name: `Automation ${unique()}`,
        triggerType: 'comment',
        matchMode: 'keywords',
        keywords: ['price'],
        linkMode: 'one_tap',
        linkType: 'seller_site',
        linkUrl: shop.siteUrl(),
        linkButtonTitle: 'Open the link',
        triggers: triggers ?? (mediaId ? [{ channel, targetType, mediaId }] : []),
        variants: variants ?? [{ label: 'A', body: body ?? 'Hi {first_name}, here is the link you asked for.', buttonTitle: buttonTitle ?? 'Open the link', fallbackText: fallbackText ?? 'Here is the link you asked for: {url}' }],
        ...rest,
      };
    },
    /** POSTs a builder form and returns the raw answer, for tests about what the builder refuses. */
    tryAutomation: (o = {}) => api(world, business, token, '/automations', { method: 'POST', body: shop.automationBody(o) }),
    /** Saves an automation through the API, then puts it in `state`. Going live has its own tests, so here the state is set directly. */
    async automate({ state = 'live', ...o } = {}) {
      let { mediaId } = o;
      if (mediaId === undefined && !o.triggers && (o.triggerType ?? 'comment') === 'comment') mediaId = await shop.reel();
      const saved = need(await shop.tryAutomation({ ...o, mediaId }), 201, 'Saving an automation').json();
      await shop.setState(saved.id, state);
      return { ...saved, state, mediaId };
    },
    setState: (id, state) => sql(`UPDATE automations SET state = $3, link_status = 'ok', link_checked_at = now() WHERE tenant_id = $1 AND id = $2`, [tenantId, id, state]),
  };
  return shop;
}

/** The body Meta sends for one new comment on this business's account. */
export function commentPayload(shop, { id = unique(), mediaId, text = 'price', from, productType = 'REELS', parentId, verb, field = 'comments' }) {
  return { object: 'instagram', entry: [{ id: shop.igUserId, time: Math.floor(Date.now() / 1000), changes: [{ field, value: { id, text, from, media: { id: mediaId, media_product_type: productType }, ...(parentId ? { parent_id: parentId } : {}), ...(verb ? { verb } : {}) } }] }] };
}

// ---- checks that repeat ----

export async function assertNoDm(shop, what = 'No DM should have gone out') {
  assert.deepEqual((await shop.dms()).map((m) => m.message), [], what);
  assert.deepEqual((await shop.sendCalls()).map((c) => c.status), [], `${what}: Instagram was still called`);
}

export async function assertReason(shop, reason, commentId) {
  const reasons = await shop.reasons(commentId);
  assert.ok(reasons.includes(reason), `Expected reason ${reason}${commentId ? ` for comment ${commentId}` : ''}, got: ${[...new Set(reasons)].join(', ') || '(none)'}`);
}

/** A refused save: HTTP 400, naming the rule that broke. */
export function assertRefused(res, reason, what = 'The save') {
  assert.equal(res.status, 400, `${what} should be refused, got ${res.status}: ${res.text.slice(0, 300)}`);
  const body = res.json();
  assert.equal(body.code, 'validation_failed');
  if (reason) assert.equal(body.reason, reason, `${what}: ${JSON.stringify(body)}`);
  return body;
}

export const secondsBetween = (a, b) => Math.abs(new Date(a).getTime() - new Date(b).getTime()) / 1000;

/** Fails with the place it appears, if `value` mentions the platform in any way a shopper could see. */
export function assertNoPlatformText(value, where = 'The message') {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  const at = text.search(/bhava\b|powered by|made with/i);
  assert.equal(at, -1, `${where} names the platform: ...${text.slice(Math.max(0, at - 60), at + 60)}...`);
}

/** Saves a set of public replies on the brand kit. */
export const REPLIES = ['Sent you a DM!', 'Check your DMs', 'Just messaged you', 'Look in your inbox', 'DM is on its way', 'Have a look at your DMs', 'Message sent', 'We have replied in DM', 'Details are in your DMs', 'You have got mail'];
export async function savePublicReplies(shop, n = 5) {
  return shop.call('/brand-kit', 200, { method: 'PATCH', body: { publicReplyVariants: REPLIES.slice(0, n) } }, 'Saving public replies');
}

/** Connects a Facebook Page by the real consent flow. */
export async function connectPage(world, shop, { pageId = numericId(10_200_000_000_000n), linkIg = false } = {}) {
  const { token } = await world.meta.post('/pages', { pageId, name: `${shop.slug} page`, ...(linkIg ? { igUserId: shop.igUserId } : {}), subscribedFields: ['feed', 'messages', 'messaging_postbacks'] });
  await world.meta.post('/facebook/login-next', { pageIds: [pageId] });
  const { authorizeUrl } = await shop.call('/facebook/connect', 200, { method: 'POST', body: {} }, 'Starting the Facebook connection');
  const consent = await fetch(authorizeUrl, { redirect: 'manual' });
  assert.equal(consent.status, 302, 'Facebook consent');
  const back = new URL(consent.headers.get('location'));
  const done = await hit(world, `${back.pathname}${back.search}`, { host: shop.host });
  assert.ok(done.status < 400, `The Facebook callback answered ${done.status}: ${done.text.slice(0, 200)}`);
  // Consent hands the app a Page token of its own, so that is the one a test has to expire.
  const [row] = await shop.sql('SELECT access_token_enc FROM fb_pages WHERE tenant_id = $1 AND page_id = $2', [shop.tenantId, pageId]);
  assert.ok(row?.access_token_enc, 'The connected Page has a stored token');
  return { pageId, pageToken: world.secrets.decrypt(row.access_token_enc), seededToken: token };
}

/** Connects (or reconnects) Instagram by the real consent flow. */
export async function connectInstagramFlow(world, shop, nextLogin = {}) {
  await world.meta.post('/oauth/next', { igUserId: shop.igUserId, ...nextLogin });
  const { authorizeUrl } = await shop.call('/instagram/connect', 200, { method: 'POST', body: {} }, 'Starting the Instagram connection');
  const consent = await fetch(authorizeUrl, { redirect: 'manual' });
  assert.equal(consent.status, 302, 'Instagram consent');
  const back = new URL(consent.headers.get('location'));
  const done = await hit(world, `${back.pathname}${back.search}`, { host: shop.host });
  assert.ok(done.status < 400, `The Instagram callback answered ${done.status}: ${done.text.slice(0, 200)}`);
  // D-4: the callback saves nothing; whoever started the connect finishes it in their own session. This shop started
  // it with its API token, as the owner app does, so Meta's answer comes back to the app's scheme and the app finishes.
  const location = done.headers?.location ?? (typeof done.headers?.get === 'function' ? done.headers.get('location') : null);
  const next = location ? new URL(location, 'http://relative.invalid') : null;
  // How the connect ended, for a test that needs it to have worked: the finish step's outcome, or the word the callback
  // sent back when there was nothing to finish (failed, denied...).
  done.outcome = next?.searchParams.get('instagram') ?? null;
  if (done.outcome === 'finish') {
    done.outcome = (await shop.call('/instagram/connect/finish', 200, { method: 'POST', body: { finishToken: next.searchParams.get('f') } }, 'Finishing the Instagram connection')).outcome;
  }
  return done;
}

/** An automation that answers story mentions. Which trigger row a mention takes isn't in the contract, so each form it allows is tried. */
export async function mentionAutomation(shop) {
  const forms = [[{ channel: 'instagram', targetType: 'any_story' }], [{ channel: 'instagram', targetType: 'dm' }], []];
  let last;
  for (const triggers of forms) {
    last = await shop.tryAutomation({ triggerType: 'story_mention', keywords: [], matchMode: 'any', anyModeAcknowledged: true, triggers });
    if (last.status === 201) {
      await shop.setState(last.json().id, 'live');
      return last.json();
    }
  }
  return need(last, 201, 'Saving a story mention automation').json();
}

/** Swaps the stored token and bumps its version, the way a successful refresh does. */
export async function swapToken(shop, newToken) {
  const before_ = (await shop.account()).token_version;
  await shop.repos.igAccounts.setToken(shop.igUserId, newToken);
  if ((await shop.account()).token_version === before_) await shop.sql('UPDATE ig_accounts SET token_version = token_version + 1 WHERE tenant_id = $1 AND ig_user_id = $2', [shop.tenantId, shop.igUserId]);
}
