import os from 'node:os';
import { withTenant } from '../tenancy.js';
import { log, reportError } from './log.js';

/**
 * Background jobs. One interface, two drivers (QUEUE_DRIVER):
 *   pg     the `jobs` table in Postgres (QA)
 *   redis  BullMQ on Redis (production)
 *
 *   enqueue(queue, payload, { tenantId, delayMs, dedupeKey, maxAttempts, retryInFlight, unlessWaiting }) -> id | null
 *       dedupeKey: a second job with the same key in the same queue is dropped (returns null).
 *       unlessWaiting (pg; a job with no delay, called outside a request transaction): not added (returns null) while the queue
 *       already has a job ready to run that no worker has taken yet. That job starts after this call, so it reads whatever the
 *       caller committed before calling; one that a worker has taken may have read past it, so it does not count. Inside a
 *       request transaction the caller's writes are not committed yet, so the job is always added (and runs after the commit,
 *       as before). For a job that only says "look again" (the send engine's turn). The redis driver always adds.
 *       retryInFlight: false (default) means a job running when its worker died is marked
 *       'unknown' and never run again, because its side effect (a DM) may already have happened.
 *   work(queue, handler, { concurrency }) starts processing; handler(job) runs as job.tenantId's business.
 *       Throw to retry with backoff, up to maxAttempts.
 *   every(queue, intervalMs, payload) enqueues one job per interval, however many servers call it.
 *   stats() -> { [queue]: { queued, delayed, running, failed, unknown } } for every queue any process has used:
 *       queued is ready to run now, delayed waits for its time (a delay or a retry's backoff).
 *   oldestWaiting() -> { [queue]: seconds } how long the oldest ready job of each queue has waited (queues with one only).
 *   waitingByTenant() -> [{ tenantId, depth, oldestSeconds }] the ready jobs of every queue, per business that has any
 *       (a job with no business is in none), sorted by tenantId: ops-metrics samples each business's queue depth from it.
 *   lastFinished(queue) -> Date | null when the newest job of that queue finished well (done / completed), null when none is kept
 *       (finished jobs are kept 14 days in both drivers: pg by cleanup, BullMQ by removeOnComplete): the go-live backup check reads it.
 *   declare(...names) a process that enqueues to queues but runs none (the web app) names the ones it knows: stats() lists each, with zeros,
 *       from the first scrape, so queue_jobs is served on a fresh process. A queue a process works is declared by work().
 *   onRun(listener) listener({ queue, result: 'ok' | 'failed' }) after every run of a job in this process (metrics).
 *   close()
 * config.queuePrefix (redis only; empty by default, as production runs) puts every Redis key the queue writes under
 * "<queuePrefix>:": BullMQ's queues, the queue registry and the dedupe keys. One Redis then holds several apps' queues apart,
 * each app with its own database: the tests give every app they start its own (test/helpers.js), as its own Postgres database.
 * A job that throws is reported (reportError 'job.failed') by the one run path both drivers share (runJob).
 */
/** The platform's own queues (the worker registers their jobs); the web app declares them at start. */
export const HOUSEKEEPING = 'system.housekeeping';
export const BACKUP = 'system.backup';

export function createQueue(config = {}, { db, bullmq, redis } = {}) {
  const driver = config.queueDriver || 'pg';
  if (driver === 'pg') return pgQueue(db?.platform ?? db, config); // the queue serves every business from one table
  if (driver === 'redis') return redisQueue(config, { bullmq, redis }); // bullmq and redis: stand-ins for the tests
  throw new Error(`Unknown QUEUE_DRIVER "${driver}" (use pg or redis)`);
}

export const backoffMs = (attempt) => Math.min(60 * 60_000, 1000 * 2 ** Math.max(0, attempt - 1)); // 1s, 2s, 4s … max 1h

const workerId = () => `${os.hostname()}:${process.pid}`;

/**
 * True only when this call is known to be outside a request transaction: there db.afterCommit runs a hook at once, while inside
 * one it keeps the hook for the commit (what the caller wrote is not committed yet). A handle without afterCommit counts as inside.
 */
function outsideRequestTx(db) {
  if (typeof db.afterCommit !== 'function') return false;
  let atOnce = false;
  db.afterCommit(() => { atOnce = true; });
  return atOnce;
}

/** One report for a job that threw, in both drivers (the log scrubs the message): final is true when no retry follows. */
function reportJobFailure(err, { queue, attempt, maxAttempts, final }) {
  reportError(err, { msg: 'job.failed', queue, attempt, final: final ?? attempt >= maxAttempts });
}

async function runHandler(handler, job) {
  return job.tenantId ? withTenant(job.tenantId, () => handler(job)) : handler(job);
}

/** The listeners of onRun(): one that throws is reported and never changes how the job ended. */
function runListeners() {
  const listeners = [];
  return {
    add: (fn) => listeners.push(fn),
    emit(event) {
      for (const fn of listeners) {
        try {
          fn(event);
        } catch (err) {
          reportError(err, { msg: 'queue.listener_failed', queue: event.queue });
        }
      }
    },
  };
}

/** Runs one job in either driver: tells the onRun listeners how it ended and reports a job that throws, then rethrows it. */
async function runJob(listeners, handler, job, { maxAttempts }) {
  try {
    const out = await runHandler(handler, job);
    listeners.emit({ queue: job.queue, result: 'ok' });
    return out;
  } catch (err) {
    listeners.emit({ queue: job.queue, result: 'failed' });
    reportJobFailure(err, { queue: job.queue, attempt: job.attempt, maxAttempts, final: err?.name === 'UnrecoverableError' ? true : undefined });
    throw err;
  }
}

function pgQueue(db, config) {
  if (!db) throw new Error('The pg queue needs the database');
  const pollMs = config.queuePollMs ?? 500;
  const leaseMs = config.queueLeaseMs ?? 5 * 60_000;
  const loops = [];
  const listeners = runListeners();
  const declared = new Set();
  let closed = false;

  // How the work loops find work. A loop with nothing to run waits here, and one probe every pollMs asks the jobs table once
  // which of the waiting loops' queues have a ready job, so idle polling costs one read a poll for the whole process, not a
  // write per queue: with ~60 queues worked, per-queue claim polling (and a stale sweep on each) used most of the database.
  // Stale running jobs are swept on a clock of their own: a lease can't expire faster than leaseMs, so a sweep every tenth of
  // it finds a dead worker's job just as soon as before.
  const idle = new Map(); // queue -> Set of resolve functions of the loops waiting on it
  let probeTimer = null;
  let probing = null;
  let lastSweep = 0;
  const sweepEveryMs = Math.max(pollMs, Math.floor(leaseMs / 10));

  async function sweepIfDue() {
    const at = Date.now();
    if (at - lastSweep < sweepEveryMs) return;
    lastSweep = at;
    await recoverStale();
  }

  function wake(queue) {
    const waiting = idle.get(queue);
    if (!waiting) return;
    idle.delete(queue);
    for (const resolve of waiting) resolve();
  }

  async function probe() {
    try {
      await sweepIfDue();
      const names = [...idle.keys()];
      if (!names.length) return;
      const rows = await db.query(`SELECT DISTINCT queue FROM jobs WHERE status = 'queued' AND run_at <= now() AND queue = ANY($1::text[])`, [names]);
      for (const row of rows) wake(row.queue);
    } catch (err) {
      reportError(err, { msg: 'queue.poll_failed' });
    }
  }

  function scheduleProbe() {
    if (probeTimer || closed) return;
    probeTimer = setTimeout(async () => {
      probing = probe();
      await probing;
      probing = null;
      probeTimer = null;
      if (idle.size && !closed) scheduleProbe();
    }, pollMs);
  }

  function waitForWork(queue) {
    return new Promise((resolve) => {
      if (!idle.has(queue)) idle.set(queue, new Set());
      idle.get(queue).add(resolve);
      scheduleProbe();
    });
  }

  /** Claims up to `limit` ready jobs of one queue and runs them, one after another. Returns how many ran. */
  async function runReady(queue, handler, limit) {
    const rows = await claim(queue, limit);
    for (const row of rows) {
      const job = { id: String(row.id), queue, tenantId: row.tenant_id, payload: row.payload, attempt: row.attempts };
      try {
        await runJob(listeners, handler, job, { maxAttempts: row.max_attempts });
        await finish(row);
      } catch (err) {
        await finish(row, err);
      }
    }
    return rows.length;
  }

  /** Running jobs whose worker stopped renewing them: rerun if safe, otherwise mark unknown. */
  async function recoverStale() {
    await db.query(
      `UPDATE jobs SET status = CASE WHEN retry_in_flight AND attempts < max_attempts THEN 'queued' ELSE 'unknown' END,
         last_error = 'worker stopped while running', locked_by = NULL, lease_until = NULL,
         finished_at = CASE WHEN retry_in_flight AND attempts < max_attempts THEN NULL ELSE now() END
       WHERE status = 'running' AND lease_until < now()`,
    );
  }

  async function claim(queue, n) {
    return db.query(
      `UPDATE jobs SET status = 'running', attempts = attempts + 1, locked_by = $3,
         lease_until = now() + make_interval(secs => $4::float / 1000)
       WHERE id IN (
         SELECT id FROM jobs WHERE queue = $1 AND status = 'queued' AND run_at <= now()
         ORDER BY run_at, id FOR UPDATE SKIP LOCKED LIMIT $2)
       RETURNING id, queue, tenant_id, payload, attempts, max_attempts`,
      [queue, n, workerId(), leaseMs],
    );
  }

  /**
   * Writes a run's result, only while the job is still held by the claim that ran it. Every claim adds one to attempts, so
   * (id, attempts, status 'running') names one claim; locked_by can't, since the loops of one process share it. A claim
   * whose lease ran out may still be in its handler when the stale sweep hands the job on (or marks it unknown, or a
   * shutdown releases it): its late result must not overwrite the claim that holds the job now, or put an unknown job
   * back in the queue (LEASE-FENCE). Such a result is dropped and logged.
   */
  async function finish(row, err) {
    const written = !err
      ? await db.query(
        `UPDATE jobs SET status = 'done', finished_at = now(), lease_until = NULL
         WHERE id = $1 AND attempts = $2 AND status = 'running' RETURNING id`,
        [row.id, row.attempts],
      )
      : await db.query(
        `UPDATE jobs SET status = $3, last_error = $4, lease_until = NULL, locked_by = NULL,
           run_at = CASE WHEN $3 = 'queued' THEN now() + make_interval(secs => $5::float / 1000) ELSE run_at END,
           finished_at = CASE WHEN $3 = 'failed' THEN now() ELSE NULL END
         WHERE id = $1 AND attempts = $2 AND status = 'running' RETURNING id`,
        [row.id, row.attempts, row.attempts < row.max_attempts ? 'queued' : 'failed', String(err?.message || err).slice(0, 1000), backoffMs(row.attempts)],
      );
    if (!written.length) log.warn('queue.lease_lost', { queue: row.queue, jobId: String(row.id), attempt: row.attempts, result: err ? 'failed' : 'done' });
  }

  return {
    driver: 'pg',
    recoverStale,
    async enqueue(queue, payload = {}, { tenantId = null, delayMs = 0, dedupeKey = null, maxAttempts = 5, retryInFlight = false, unlessWaiting = false } = {}) {
      // One statement either way: with unlessWaiting the "already waiting" check is the insert's own condition (jobs_ready_idx).
      const coalesce = unlessWaiting && !(delayMs > 0) && outsideRequestTx(db);
      const [row] = await db.query(
        coalesce
          ? `INSERT INTO jobs (queue, tenant_id, payload, run_at, dedupe_key, max_attempts, retry_in_flight)
             SELECT $1::text, $2::integer, $3::jsonb, now() + make_interval(secs => $4::float / 1000), $5::text, $6::integer, $7::boolean
             WHERE NOT EXISTS (SELECT 1 FROM jobs WHERE queue = $1::text AND status = 'queued' AND run_at <= now())
             ON CONFLICT (queue, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING
             RETURNING id`
          : `INSERT INTO jobs (queue, tenant_id, payload, run_at, dedupe_key, max_attempts, retry_in_flight)
             VALUES ($1, $2, $3, now() + make_interval(secs => $4::float / 1000), $5, $6, $7)
             ON CONFLICT (queue, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING
             RETURNING id`,
        [queue, tenantId, JSON.stringify(payload), delayMs, dedupeKey, maxAttempts, retryInFlight],
      );
      // A loop of this process waiting on the queue starts now; other processes' loops find it at their next probe. Inside a
      // request transaction (db.requestTx) the job is in that transaction, so the loop is woken once it has committed. One not
      // added because a job is waiting wakes them too: that job may be another process's, which they would find only at a probe.
      if ((row || coalesce) && !(delayMs > 0)) (db.afterCommit ?? ((wakeNow) => wakeNow()))(() => wake(queue));
      return row ? String(row.id) : null;
    },
    /** Runs ready jobs once (also used by tests), after sweeping stale running jobs. Returns how many ran. */
    async drain(queue, handler, { limit = 100 } = {}) {
      await recoverStale();
      return runReady(queue, handler, limit);
    },
    declare(...names) {
      for (const name of names.flat()) declared.add(String(name));
    },
    work(queue, handler, { concurrency = 1 } = {}) {
      declared.add(queue);
      const loop = async () => {
        while (!closed) {
          let ran = 0;
          try {
            await sweepIfDue();
            ran = await runReady(queue, handler, concurrency);
          } catch (err) {
            reportError(err, { msg: 'queue.poll_failed', queue });
          }
          if (!ran && !closed) await waitForWork(queue);
        }
      };
      loops.push(loop());
    },
    async every(queue, intervalMs, payload = {}) {
      const slot = Math.floor(Date.now() / intervalMs);
      return this.enqueue(queue, payload, { dedupeKey: `every:${slot}`, retryInFlight: true });
    },
    onRun: (fn) => listeners.add(fn),
    async stats() {
      const rows = await db.query(
        `SELECT queue, CASE WHEN status = 'queued' AND run_at > now() THEN 'delayed' ELSE status END AS status, count(*)::int AS n
           FROM jobs WHERE status IN ('queued', 'running', 'failed', 'unknown') GROUP BY 1, 2`,
      );
      const out = {};
      for (const name of declared) out[name] = emptyCounts();
      for (const r of rows) (out[r.queue] ??= emptyCounts())[r.status] = r.n;
      return out;
    },
    async oldestWaiting() {
      const rows = await db.query(
        `SELECT queue, extract(epoch FROM now() - min(run_at))::float AS age FROM jobs WHERE status = 'queued' AND run_at <= now() GROUP BY queue`,
      );
      return Object.fromEntries(rows.map((r) => [r.queue, Math.max(0, Number(r.age))]));
    },
    async waitingByTenant() {
      const rows = await db.query(
        `SELECT tenant_id, count(*)::int AS depth, greatest(0, extract(epoch FROM now() - min(run_at)))::float AS oldest
           FROM jobs WHERE status = 'queued' AND run_at <= now() AND tenant_id IS NOT NULL GROUP BY tenant_id ORDER BY tenant_id`,
      );
      return rows.map((r) => ({ tenantId: Number(r.tenant_id), depth: Number(r.depth), oldestSeconds: Math.max(0, Number(r.oldest)) }));
    },
    async lastFinished(queue) {
      const [row] = await db.query(`SELECT max(finished_at) AS at FROM jobs WHERE queue = $1 AND status = 'done'`, [queue]);
      return row?.at ? new Date(row.at) : null;
    },
    /** Deletes finished jobs older than `days`. */
    async cleanup(days = 14) {
      await db.query(`DELETE FROM jobs WHERE status = 'done' AND finished_at < now() - make_interval(days => $1)`, [days]);
    },
    async close() {
      closed = true;
      clearTimeout(probeTimer);
      probeTimer = null;
      for (const queue of [...idle.keys()]) wake(queue);
      await Promise.all(loops);
      await probing;
    },
  };
}

const emptyCounts = () => ({ queued: 0, delayed: 0, running: 0, failed: 0, unknown: 0 });

/** The Redis set of every queue name any process has worked or enqueued to, so the web process's stats see the worker's queues. */
export const QUEUE_REGISTRY_KEY = 'bhava:queues';

/** How many waiting jobs waitingByTenant() reads from one Redis queue at a time, and at most in all from one queue. */
export const WAITING_PAGE = 500;
export const WAITING_LIMIT = 20_000;

/** When a BullMQ job became ready: its creation plus its first delay, or the start of its last attempt when it is a retry. */
export const readyAt = (job) => Math.max(Number(job.timestamp) + Number(job.opts?.delay ?? 0), Number(job.processedOn ?? 0));

/**
 * The Redis keys of a queue with config.queuePrefix `prefix`: BullMQ's own prefix (its default, 'bull', when there is none),
 * the registry key, and the start of every dedupe key. With a prefix, every key the queue writes begins "<prefix>:".
 */
export function queueKeys(prefix = '') {
  const p = String(prefix ?? '');
  if (/\s/.test(p)) throw new Error('queuePrefix may not contain spaces');
  const under = (key) => (p ? `${p}:${key}` : key);
  return { bullPrefix: p ? under('bull') : null, registry: under(QUEUE_REGISTRY_KEY), dedupe: (queue, jobId) => under(`bhava:dedupe:${queue}:${jobId}`) };
}

function redisQueue(config, injected = {}) {
  if (!config.redisUrl) throw new Error('REDIS_URL is required when QUEUE_DRIVER=redis');
  const keys = queueKeys(config.queuePrefix);
  // BullMQ's options name a prefix only when one is set, so without one the queues are exactly BullMQ's defaults.
  const scoped = keys.bullPrefix ? { prefix: keys.bullPrefix } : {};
  let libPromise;
  const lib = () => (libPromise ??= injected.bullmq ? Promise.resolve(injected.bullmq) : import('bullmq'));
  const connection = () => {
    const u = new URL(config.redisUrl);
    return {
      host: u.hostname,
      port: Number(u.port || 6379),
      // The database number in the address (redis://host/3), as ioredis reads it for the cache and the readiness probe.
      db: /^\/\d+$/.test(u.pathname) ? Number(u.pathname.slice(1)) : undefined,
      username: u.username || undefined,
      password: u.password ? decodeURIComponent(u.password) : undefined,
      tls: u.protocol === 'rediss:' ? {} : undefined,
      maxRetriesPerRequest: null,
    };
  };
  const queues = new Map();
  const workers = [];
  const listeners = runListeners();
  let registryClient;
  const registry = () => (registryClient ??= injected.redis
    ? Promise.resolve(injected.redis)
    : import('ioredis').then(({ default: Redis }) => new Redis(connection())));
  const registered = new Set();
  async function register(name) {
    if (registered.has(name)) return;
    await (await registry()).sadd(keys.registry, name);
    registered.add(name);
  }
  /** Every queue name in the registry and this process's own, sorted. */
  async function names() {
    const listed = await (await registry()).smembers(keys.registry);
    return [...new Set([...listed, ...registered])].sort();
  }
  // The promise is kept, so two callers asking for one queue at once get the same Queue (and one connection), not two.
  function queueFor(name) {
    if (!queues.has(name)) queues.set(name, lib().then(({ Queue }) => new Queue(name, { connection: connection(), ...scoped })));
    return queues.get(name);
  }

  return {
    driver: 'redis',
    async enqueue(queue, payload = {}, { tenantId = null, delayMs = 0, dedupeKey = null, maxAttempts = 5, retryInFlight = false } = {}) {
      await register(queue);
      const q = await queueFor(queue);
      const jobId = dedupeKey ? String(dedupeKey).replace(/:/g, '_') : undefined; // BullMQ ids can't contain ':'
      if (jobId) {
        const client = await q.client;
        const first = await client.set(keys.dedupe(queue, jobId), '1', 'EX', 30 * 86_400, 'NX');
        if (!first) return null;
      }
      const job = await q.add(queue, { payload, tenantId, retryInFlight }, {
        jobId,
        delay: delayMs,
        attempts: maxAttempts,
        backoff: { type: 'exponential', delay: 1000 },
        removeOnComplete: { age: 14 * 86_400 },
        removeOnFail: false,
      });
      return String(job.id);
    },
    async declare(...names) {
      await Promise.all(names.flat().map((name) => register(String(name))));
    },
    work(queue, handler, { concurrency = 1 } = {}) {
      const start = (async () => {
        const { Worker, UnrecoverableError } = await lib();
        await register(queue);
        const worker = new Worker(queue, async (bjob) => {
          // A job started before but never finished means its worker died mid-run. Unless it is
          // safe to repeat, it ends as 'unknown' instead of running again (same rule as the pg driver).
          if (!bjob.data.retryInFlight && (bjob.attemptsStarted ?? 0) > (bjob.attemptsMade ?? 0) + 1) {
            throw new UnrecoverableError('unknown: worker stopped while running');
          }
          const job = { id: String(bjob.id), queue, tenantId: bjob.data.tenantId, payload: bjob.data.payload, attempt: (bjob.attemptsMade ?? 0) + 1 };
          return runJob(listeners, handler, job, { maxAttempts: bjob.opts?.attempts ?? 1 });
        }, { connection: connection(), concurrency, maxStalledCount: 1, ...scoped });
        worker.on('error', (err) => reportError(err, { msg: 'queue.worker_error', queue }));
        workers.push(worker);
      })();
      start.catch((err) => reportError(err, { msg: 'queue.failed_to_start', queue }));
    },
    async every(queue, intervalMs, payload = {}) {
      const slot = Math.floor(Date.now() / intervalMs);
      return this.enqueue(queue, payload, { dedupeKey: `every-${slot}`, retryInFlight: true });
    },
    onRun: (fn) => listeners.add(fn),
    async stats() {
      // Every queue any process has used is in the registry (a shared server holds many), so they are asked together: asked one by one
      // the readiness probe's time grows with their number and passes its limit before the connections are made.
      const out = {};
      const rows = await Promise.all((await names()).map(async (name) => {
        const q = await queueFor(name);
        const c = await q.getJobCounts('waiting', 'delayed', 'active', 'failed');
        const unknown = c.failed ? (await q.getFailed(0, 1000)).filter((j) => /^unknown:/.test(j?.failedReason || '')).length : 0;
        return [name, { queued: c.waiting, delayed: c.delayed, running: c.active, failed: c.failed - unknown, unknown }];
      }));
      for (const [name, counts] of rows) out[name] = counts;
      return out;
    },
    async oldestWaiting() {
      const out = {};
      const now = Date.now();
      const rows = await Promise.all((await names()).map(async (name) => {
        const [oldest] = (await (await queueFor(name)).getWaiting(0, 0)).filter(Boolean); // BullMQ lists the oldest first here
        return [name, oldest];
      }));
      for (const [name, oldest] of rows) if (oldest) out[name] = Math.max(0, (now - readyAt(oldest)) / 1000);
      return out;
    },
    async waitingByTenant({ page = WAITING_PAGE, limit = WAITING_LIMIT } = {}) {
      // A BullMQ job's business is in its data (enqueue above), and Redis has no index by it, so the ready jobs are read: every
      // registered queue at once, as stats() does, each a page at a time from its oldest, up to `limit` (a sample every few
      // minutes, not a count to bill by). While workers take jobs from the oldest end a page can shift, so the sample is
      // approximate on a busy queue, as any count read during work is.
      const now = Date.now();
      const byTenant = new Map();
      await Promise.all((await names()).map(async (name) => {
        const q = await queueFor(name);
        for (let start = 0; start < limit; start += page) {
          const jobs = await q.getWaiting(start, Math.min(start + page, limit) - 1);
          for (const job of jobs) {
            const tenantId = job?.data?.tenantId;
            if (tenantId === null || tenantId === undefined) continue;
            const key = Number(tenantId);
            const seen = byTenant.get(key) ?? { tenantId: key, depth: 0, oldestSeconds: 0 };
            seen.depth += 1;
            seen.oldestSeconds = Math.max(seen.oldestSeconds, (now - readyAt(job)) / 1000);
            byTenant.set(key, seen);
          }
          if (jobs.length < Math.min(page, limit - start)) break;
        }
      }));
      return [...byTenant.values()].sort((x, y) => x.tenantId - y.tenantId);
    },
    async lastFinished(queue) {
      // BullMQ keeps the completed jobs ordered by when they finished; the newest is first in the descending list.
      const [newest] = (await (await queueFor(queue)).getJobs(['completed'], 0, 0, false)).filter(Boolean);
      return newest?.finishedOn ? new Date(Number(newest.finishedOn)) : null;
    },
    async cleanup() {},
    async close() {
      await Promise.all(workers.map((w) => w.close()));
      await Promise.all((await Promise.all([...queues.values()])).map((q) => q.close()));
      if (registryClient && !injected.redis) await (await registryClient).quit();
    },
  };
}
