/**
 * R-05 (G-10): the whole test suite on the production drivers, with no code change.
 *
 *   drivers_are_production   Postgres with two logins, Redis, the analytics database and an S3-compatible store answer, and the
 *                            app's settings name the production driver for each (QUEUE_DRIVER, CACHE_DRIVER, ANALYTICS_DRIVER, STORAGE_DRIVER)
 *   no_source_change         git shows the same commit and the same changed files after the run as before it (a checksum of each)
 *   suite_passes             every test passes; a test that fails here is run again on the simple drivers (built-in database,
 *                            memory, local files), and the report names each that passes there and fails here, each that
 *                            fails on both, and each that did not run or is skipped there (so where it fails is not known)
 *
 * The suite runs against a bucket, an analytics database and (empty) Redis made for this run, and on the Postgres server at
 * TEST_DATABASE_URL, where the tests make their own databases; the ones this run made are dropped at the end.
 * With READINESS_ALLOW_SIMPLE_DRIVERS=1 a service that is not named may be left out; the report then says `reduced: true`.
 * READINESS_SHARD ("k/n") runs only shard k of n of the suite, split exactly as the CI shards are (tools/ci-shard.mjs), so n jobs
 * together run every file once. The whole suite is ~100+ minutes of work, far more than one runner does in the time limit; the
 * prod.yml job therefore runs r05 as shards, each of which is the full check (drivers, no source change, suite) on its files.
 * READINESS_TEST_FILES (comma separated) names other test files than the whole suite; it is for trying the check itself.
 * The files run READINESS_TEST_CONCURRENCY (default 4) at a time, except those of SOLO_FILES (tools/ci-shard.mjs): a file with a
 * wall-clock-limited full-volume test (C-09's) runs after the others, alone, as every file runs in the ci.yml jobs (runSplit in
 * tools/prod-checks/suite.mjs). It stays in its shard and runs once; the rerun on the simple drivers splits the same way.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { shardFiles, testCiFiles } from '../ci-shard.mjs';
import { STEPS } from '../prod-checks/steps.mjs';
import { createCleanup } from '../prod-checks/cleanup.mjs';
import { assertLocalServices, makeScrub } from '../prod-checks/guard.mjs';
import { createReport, describeProblems } from '../prod-checks/report.mjs';
import { claimRedis, pingServices, provisionBucket, provisionClickhouse, s3Settings, withClient } from '../prod-checks/services.mjs';
import { allLoopback } from '../prod-checks/stack.mjs';
import { compareRuns, counts, failures, gitState, runSplit, sourceChanges } from '../prod-checks/suite.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const BASICS = ['PATH', 'Path', 'SystemRoot', 'SYSTEMROOT', 'windir', 'TEMP', 'TMP', 'TMPDIR', 'HOME', 'USERPROFILE', 'LANG', 'COMSPEC', 'ComSpec', 'PG_BIN_DIR'];
const basics = () => Object.fromEntries(BASICS.filter((k) => process.env[k] !== undefined).map((k) => [k, process.env[k]]));
/** A name for this run, which the databases its suite makes carry (TEST_DB_RUN, test/helpers.js testDatabaseName). */
export const newTestDbRun = () => crypto.randomBytes(4).toString('hex');

/**
 * Of the databases on the server, the ones the suite of run `run` made: `t_<run>_<32 hex>`. Never another process's: the
 * server is shared, and the R-05 run that readiness.test.js starts inside the suite used to drop every test database made
 * since it began, WITH (FORCE), under the test files running beside it (R30-CONN).
 */
export function runTestDatabases(names, run) {
  if (!/^[0-9a-f]{8}$/.test(run)) throw new Error('a run name is 8 lowercase hex characters');
  const own = new RegExp(`^t_${run}_[0-9a-f]{32}$`);
  return names.filter((name) => own.test(name));
}

/** The environment the suite runs in on the production drivers. Every driver is named, so none can fall back to a simple one. */
export function productionSettings(env, { bucket, clickhouseDb, reduced, testDbRun }) {
  const settings = { TEST_DATABASE_URL: env.TEST_DATABASE_URL, TEST_DB_LOGINS: '2', TEST_DB_RUN: testDbRun };
  if (env.REDIS_URL) Object.assign(settings, { QUEUE_DRIVER: 'redis', CACHE_DRIVER: 'redis', REDIS_URL: env.REDIS_URL });
  if (env.CLICKHOUSE_URL) Object.assign(settings, { ANALYTICS_DRIVER: 'clickhouse', CLICKHOUSE_URL: env.CLICKHOUSE_URL, CLICKHOUSE_DB: clickhouseDb });
  if (env.S3_ENDPOINT && bucket) Object.assign(settings, s3Settings(env, bucket));
  if (!reduced) for (const name of ['QUEUE_DRIVER', 'CACHE_DRIVER', 'ANALYTICS_DRIVER', 'STORAGE_DRIVER']) if (!settings[name]) throw new Error(`${name} has no production service to point at`);
  return settings;
}

/** The report line for tests that failed on the production drivers and have no result on the simple ones: it says so, with each one's note. */
export function notThereLine(list, why = () => '') {
  return `${list.length} tests fail on the production drivers and have no result on the simple drivers to compare: ${describeProblems(list.map((f) => `${f.file} "${f.name}" [${f.note}]${why(f)}`), { limit: 8 })}`;
}

export async function run({ env = process.env, keep = false, log = () => {} } = {}) {
  assertLocalServices(env);
  const reduced = env.READINESS_ALLOW_SIMPLE_DRIVERS === '1';
  const scrub = makeScrub(env);
  const report = createReport('r05', { steps: STEPS.r05, scrub, reduced });
  const cleanup = createCleanup({ keep, log });
  const say = (line) => log(scrub(line));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bhava-r05-'));
  cleanup.add('work folder', () => fs.rmSync(dir, { recursive: true, force: true }));
  let settings = null;
  const testDbRun = newTestDbRun();
  const patterns = env.READINESS_TEST_FILES
    ? env.READINESS_TEST_FILES.split(',').map((s) => s.trim()).filter(Boolean)
    : env.READINESS_SHARD
      ? shardFiles('node', env.READINESS_SHARD)
      : testCiFiles();

  try {
    // The databases this run's tests make carry its name, so the ones a test left behind can be dropped at the end, and only those.
    cleanup.add('the tests\' databases', async () => {
      await withClient(env.TEST_DATABASE_URL, async (c) => {
        const names = runTestDatabases((await c.query('SELECT datname FROM pg_database')).rows.map((r) => r.datname), testDbRun);
        for (const name of names) await c.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      });
    }, { data: true });

    let redis = null;
    let clickhouse = null;
    let bucket = null;
    if (env.REDIS_URL) redis = await claimRedis({ url: env.REDIS_URL, cleanup });
    if (env.CLICKHOUSE_URL) clickhouse = await provisionClickhouse({ url: env.CLICKHOUSE_URL, cleanup, label: 'r05' });
    if (env.S3_ENDPOINT && env.S3_BUCKET) bucket = await provisionBucket({ env, cleanup, label: 'r05' });
    settings = productionSettings(env, { bucket: bucket?.bucket, clickhouseDb: clickhouse?.database, reduced, testDbRun });
    const guard = allLoopback([env.TEST_DATABASE_URL, env.REDIS_URL, env.CLICKHOUSE_URL, env.S3_ENDPOINT]);

    // ---- drivers_are_production
    await report.step('drivers_are_production', async () => {
      const answered = await pingServices({ env, bucket, redis, clickhouse });
      // The app's own settings, read the way the app reads them, name the production driver for each service.
      const read = spawnSync(process.execPath, ['--input-type=module', '-e', "import('./src/config.js').then(({config:c})=>console.log(JSON.stringify({queue:c.queueDriver,cache:c.cacheDriver,analytics:c.analyticsDriver,storage:c.storageDriver})))"], { cwd: ROOT, env: { ...basics(), ...settings }, encoding: 'utf8', windowsHide: true });
      if (read.status !== 0) throw new Error('the app could not read its settings with the production drivers set');
      const seen = JSON.parse(read.stdout.trim().split('\n').at(-1));
      const want = { queue: settings.QUEUE_DRIVER, cache: settings.CACHE_DRIVER, analytics: settings.ANALYTICS_DRIVER, storage: settings.STORAGE_DRIVER };
      const wrong = Object.entries(want).filter(([k, v]) => v && seen[k] !== v).map(([k, v]) => `${k} driver is ${seen[k]}, not ${v}`);
      if (!reduced) {
        const dropped = ['queue', 'cache', 'analytics', 'storage'].filter((k) => !want[k]);
        for (const k of dropped) wrong.push(`${k} driver is not set to a production driver`);
      }
      if (wrong.length) return { problems: wrong };
      const named = Object.entries(seen).filter(([k]) => want[k]).map(([k, v]) => `${k}=${v}`).join(' ');
      return `${answered.join(', ')} answer; two logins (TEST_DB_LOGINS=2); ${named}${reduced ? ' (reduced run)' : ''}`;
    }, { blocking: true });

    // ---- the suite, between two looks at git
    const before = gitState(ROOT);
    const passthrough = Object.fromEntries(Object.entries(env).filter(([k]) => k.startsWith('READINESS_PASS_')));
    let production = null;
    await report.step('suite_passes', async () => {
      const concurrency = Number(env.READINESS_TEST_CONCURRENCY) || 4;
      const timeoutMs = Number(env.READINESS_SUITE_TIMEOUT_MS) || 2_400_000;
      const result = await runSplit({ cwd: ROOT, env: { ...basics(), ...settings, ...passthrough }, files: patterns, resultFile: path.join(dir, 'production.jsonl'), concurrency, timeoutMs, guard });
      production = result;
      if (result.timedOut) return { problems: [`the suite did not finish in ${Math.round(timeoutMs / 60000)} minutes`] };
      if (!result.rows.length) return { problems: [`no test results were written (node exited ${result.code}): ${scrub(result.stderr.split('\n').filter(Boolean).slice(-2).join(' | '))}`] };
      const total = counts(result.rows);
      const failed = failures(result.rows);
      if (!failed.length && result.code === 0) return `${total.passed} tests passed in ${total.files} files on the production drivers (${total.skipped} skipped, 0 failed)`;
      // Run the files that failed again on the simple drivers: what passes there and fails here is what the drivers broke.
      const files = [...new Set(failed.map((f) => f.file).filter(Boolean))];
      const simple = files.length ? await runSplit({ cwd: ROOT, env: { ...basics(), ...passthrough }, files, resultFile: path.join(dir, 'simple.jsonl'), concurrency: 2, timeoutMs: 1_200_000 }) : { rows: [] };
      const { onlyHere, onBoth, notThere } = compareRuns(result.rows, simple.rows);
      const problems = [];
      if (!failed.length) problems.push(`every test passed but node exited ${result.code}`);
      // The error on one line and long enough to hold an assertion's actual and expected values (the first line alone does not say which check failed).
      const why = (f) => (f.error ? ` (${scrub(f.error.replace(/\s+/g, ' ')).slice(0, 600)})` : '');
      if (onlyHere.length) problems.push(`${onlyHere.length} tests pass on the simple drivers and fail on the production ones: ${describeProblems(onlyHere.map((f) => `${f.file} "${f.name}"${why(f)}`), { limit: 8 })}`);
      if (onBoth.length) problems.push(`${onBoth.length} tests fail on the simple drivers too: ${describeProblems(onBoth.map((f) => `${f.file} "${f.name}"${why(f)}`), { limit: 8 })}`);
      if (notThere.length) problems.push(notThereLine(notThere, why));
      return { problems };
    });

    // ---- no_source_change (after the suite, so it sees what the suite did)
    await report.step('no_source_change', async () => {
      if (!production) return { problems: ['the suite did not run'] };
      const after = gitState(ROOT);
      const changes = sourceChanges(before, after);
      if (changes.length) return { problems: changes };
      return `commit ${after.head.slice(0, 10)} and ${Object.keys(after.changed).length} locally changed files have the same checksums after the run as before it`;
    });
  } catch (err) {
    for (const name of STEPS.r05) if (!report.has(name)) report.fail(name, `not run: ${String(err.message).split('\n')[0]}`);
  } finally {
    const failed = await cleanup.run();
    cleanup.dispose();
    if (failed.length) say(`could not remove: ${failed.join(', ')}`);
  }
  return report.finish();
}
