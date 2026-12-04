// R13-CRASH-2: the web server's shutdown closed the database while work it had started itself was still going (the order
// event, notify and webhook drains, and the ops-metrics batch written 250 ms later). That work then failed with "Cannot use a
// pool after calling end" and the batch was lost. The drain now runs: the listener closes and the requests in flight finish,
// the background loops take no new turn and the turn in flight ends, the batches are written, and only then do the queue,
// cache and database close (src/server.js serverDrainSteps, src/platform/background.js).
//
// The database handle here refuses every statement once its close() has been called, as pg-pool does, and can hold every
// statement at a gate, so the background turns are certainly in flight when the drain starts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { config as baseConfig } from '../../../src/config.js';
import { MODULES } from '../../../src/modules/index.js';
import { createMetaCallObserver } from '../../../src/modules/meta-calls.js';
import { createPlatform } from '../../../src/platform/index.js';
import { drainOnSignals } from '../../../src/platform/health.js';
import { log, setLogSink } from '../../../src/platform/log.js';
import { createApp, serverDrainSteps } from '../../../src/server.js';
import { withTenant } from '../../../src/tenancy.js';
import { TEST_DATA_KEY, fakeIg, setup } from '../../helpers.js';

const POOL_ENDED = 'Cannot use a pool after calling end on the pool';

/** The handle the app gets: statements wait while `hold()` is on, and every statement after close() is refused and counted. */
function guarded(raw) {
  const state = { ended: false, late: [], held: 0, gate: null, open: null };
  const guard = (fn) => async (...args) => {
    if (state.gate) {
      state.held += 1;
      await state.gate;
    }
    if (state.ended) {
      state.late.push(String(args[0]).replace(/\s+/g, ' ').slice(0, 80));
      throw new Error(POOL_ENDED);
    }
    return fn(...args);
  };
  const db = {
    ...raw,
    query: guard(raw.query),
    exec: guard(raw.exec),
    tx: guard(raw.tx),
    ...(raw.requestTx ? { requestTx: guard(raw.requestTx) } : {}),
    platform: { ...raw.platform, query: guard(raw.platform.query), exec: guard(raw.platform.exec), tx: guard(raw.platform.tx) },
    // The real handle stays open, so the test can read what was written; the app's handle is closed for good.
    close: async () => {
      state.ended = true;
    },
  };
  return {
    db,
    state,
    hold() {
      state.gate = new Promise((resolve) => { state.open = resolve; });
    },
    release() {
      state.gate = null;
      state.open?.();
    },
  };
}

const until = async (what, check, ms = 10_000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => { setImmediate(resolve); });
  }
};

test('R13-CRASH-2: SIGTERM waits for the in-flight request, stops the background runs, writes the ops-metrics batch, then closes; exit 0', async () => {
  const { db: raw, tenant } = await setup();
  const handle = guarded(raw);
  const config = {
    ...baseConfig, storageDriver: 'memory', queueDriver: 'pg', analyticsDriver: 'pg', cacheDriver: 'memory', defaultTenant: 'default',
    platformDomain: 'bhava.test', passwordLogin: true, sessionSecret: 'test-secret', verifyToken: 'vt', appSecret: 'secret',
    publicBaseUrl: 'https://shop.test', dataKey: TEST_DATA_KEY, dryRun: false, drainGraceSeconds: 0, shutdownSeconds: 30, notifyPollMs: 0,
  };
  const platform = createPlatform(config, { db: handle.db });
  // A route of the test's own that answers only when told to: the request in flight when the drain starts.
  let answer;
  const answered = new Promise((resolve) => { answer = resolve; });
  let reached = false;
  const inFlight = { name: 'drain-test', beforeTenant: (app) => app.get('/drain-test/in-flight', async (_req, res) => {
    reached = true;
    await answered;
    res.type('text').send('done');
  }) };
  const modules = [...MODULES, inFlight];
  const metaCalls = createMetaCallObserver(modules);
  const app = createApp({ db: handle.db, config, platform, modules, metaCalls, ig: fakeIg() });
  const { ctx } = app.locals;
  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  // The server's own shutdown steps, as main() registers them; the secret source and error sink are this test's.
  serverDrainSteps({ server, db: handle.db, platform, config, secretSource: { stop: () => {} }, errorSink: { flush: async () => {} } });

  // Every loop the app started registered itself; so did the two batches once something was recorded.
  const names = platform.background.names();
  for (const loop of ['order-events', 'notify', 'payments.webhooks', 'billing.webhooks', 'shipping.webhooks', 'whatsapp.webhook', 'shopify.webhook']) {
    assert.ok(names.loops.includes(loop), `${loop} is stopped on shutdown (${names.loops.join(', ')})`);
  }

  const lines = [];
  const escaped = [];
  const onEscape = (err) => escaped.push(String(err?.message ?? err));
  process.on('unhandledRejection', onEscape);
  process.on('uncaughtException', onEscape);
  setLogSink((line, level) => {
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      entry = { msg: line };
    }
    lines.push({ level, entry });
  });
  const exits = [];
  try {
    const request = fetch(`${base}/drain-test/in-flight`, { signal: AbortSignal.timeout(30_000) });
    await until('the request to be in flight', () => reached && platform.health.inFlight === 1);

    // Background work, every statement of it held at the gate: the three in-process runs, and a call to Meta, which
    // ops-metrics and Reach Guard each batch for 250 ms.
    handle.hold();
    ctx.orderEvents.kick();
    ctx.notify.kick();
    ctx.payments.webhooks.kick();
    await withTenant(tenant, async () => metaCalls.onCall({ method: 'GET', pathname: '/ME/media', channel: 'instagram', accountId: 'ME', status: 200, ms: 12 }));
    await until('the three runs to be waiting on the database', () => handle.state.held >= 3);

    // SIGTERM. Readiness turns false, a new request is refused, the one in flight goes on.
    let backgroundStopping = false;
    const stopBackground = platform.background.stop;
    platform.background.stop = () => {
      backgroundStopping = true;
      return stopBackground();
    };
    const signal = drainOnSignals(platform.health, { log, exit: (code) => exits.push(code), proc: { once: () => {} }, name: 'server' });
    const stopping = signal('SIGTERM');
    assert.equal(platform.health.draining, true);
    answer();
    const response = await request;
    assert.equal(response.status, 200, 'the request in flight finished');
    assert.equal(await response.text(), 'done');

    // Past the listener the drain reaches the background (or, as before the fix, the database): only then do the held
    // statements go on, so a run still going when the database closes is seen.
    await until('the drain to pass the listener', () => backgroundStopping || handle.state.ended);
    assert.equal(handle.state.ended, false, 'the database is still open when the background runs are stopped');
    handle.release();
    await stopping;

    const result = await platform.health.drained;
    assert.deepEqual(result.steps.map((s) => s.name), ['http', 'background', 'batches', 'secrets', 'errors', 'queue', 'cache', 'database']);
    assert.deepEqual(result.steps.filter((s) => !s.ok), [], 'every step finished');
    assert.equal(result.timedOut, false);
    assert.deepEqual(exits, [0], 'exit code 0');
    assert.equal(handle.state.ended, true, 'the database closed last');
    assert.deepEqual(handle.state.late, [], `no statement after the pool ended ("${POOL_ENDED}")`);
    assert.deepEqual(escaped, [], 'nothing escaped');
    const problems = lines.filter((l) => l.level !== 'info').map((l) => `${l.entry.msg} ${JSON.stringify(l.entry.err?.message ?? l.entry.code ?? l.entry.error ?? '')}`);
    assert.deepEqual(problems, [], 'no warning or error was logged (no "pool after end" failure, no lost batch)');
    assert.ok(lines.some((l) => l.entry.msg === 'server.drained'), 'the drain summary is logged');
  } finally {
    setLogSink((line, level) => (level === 'error' ? process.stderr : process.stdout).write(`${line}\n`));
    process.off('unhandledRejection', onEscape);
    process.off('uncaughtException', onEscape);
    handle.release();
    server.close();
  }

  // The ops-metrics batch and Reach Guard's call counts were written before the database closed.
  const events = await raw.platform.query(`SELECT name, props FROM events WHERE tenant_id = $1 AND name = 'ops.meta_call'`, [tenant.id]);
  assert.equal(events.length, 1, 'the ops-metrics batch was written');
  assert.deepEqual(typeof events[0].props === 'string' ? JSON.parse(events[0].props) : events[0].props, { call_class: 'media', result: 'ok' });
  const calls = await raw.platform.query(`SELECT calls FROM meta_call_stats WHERE tenant_id = $1 AND account_id = 'ME'`, [tenant.id]);
  assert.deepEqual(calls.map((r) => Number(r.calls)), [1], 'Reach Guard’s call count was written');
  await raw.close();
});
