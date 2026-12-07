// G-10 to G-12: the parts the three readiness checks are built from, tested on their own: the address guard and the scrubber, the
// report, the round-robin balancer, the suite comparison, and the data-move comparison.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { CheckRefused, assertLocalServices, isAllowedHost, makeScrub } from '../../../tools/prod-checks/guard.mjs';
import { createCleanup } from '../../../tools/prod-checks/cleanup.mjs';
import { startProxy } from '../../../tools/prod-checks/proxy.mjs';
import { createReport } from '../../../tools/prod-checks/report.mjs';
import { aloneFile, compareRuns, counts, failures, gitState, runSplit, sourceChanges } from '../../../tools/prod-checks/suite.mjs';
import { SHARDS, SOLO_FILES, shardFiles, soloSplit, testCiFiles } from '../../../tools/ci-shard.mjs';
import { newTestDbRun, notThereLine, productionSettings, runTestDatabases } from '../../../tools/readiness/r05.mjs';
import { testDatabaseName } from '../../helpers.js';
import { ERROR_CHARS, errorLine } from '../../../tools/prod-checks/suite-reporter.mjs';
import { classifyDifference, compareSnapshots, configDifference } from '../../../tools/readiness/r07.mjs';

const SECRET = 'pw-zq81-secret';

// ---- the address guard -------------------------------------------------------------------------------------------------

test('the guard accepts this machine, and a CI service only in CI', () => {
  assert.doesNotThrow(() => assertLocalServices({ TEST_DATABASE_URL: `postgres://u:${SECRET}@127.0.0.1:5432/x`, REDIS_URL: 'redis://localhost:6379', CLICKHOUSE_URL: 'http://ci:ci@[::1]:8123', S3_ENDPOINT: 'http://127.0.0.1:9000' }));
  assert.equal(isAllowedHost('postgres', { GITHUB_ACTIONS: 'true' }), true);
  assert.equal(isAllowedHost('postgres', {}), false, 'a service name means nothing outside CI');
  assert.throws(() => assertLocalServices({ REDIS_URL: 'redis://redis:6379' }), CheckRefused);
  assert.doesNotThrow(() => assertLocalServices({ REDIS_URL: 'redis://redis:6379', GITHUB_ACTIONS: 'true' }));
});

test('the guard refuses every address that is not local, naming the setting and never the address', () => {
  for (const [name, value] of [
    ['TEST_DATABASE_URL', `postgres://admin:${SECRET}@db.prod-cluster.example.com:5432/bhava`],
    ['REDIS_URL', `rediss://:${SECRET}@10.0.0.5:6380`],
    ['CLICKHOUSE_URL', 'https://analytics.example.com:8443'],
    ['S3_ENDPOINT', 'https://s3.ap-south-1.amazonaws.com'],
    ['S3_ENDPOINT', 'http://127.0.0.1.nip.io:9000'],
    ['TEST_DATABASE_URL', 'not an address'],
  ]) {
    assert.throws(() => assertLocalServices({ [name]: value }), (err) => {
      assert.ok(err instanceof CheckRefused, value);
      assert.ok(err.message.includes(name));
      assert.equal(err.message.includes(SECRET), false);
      assert.equal(err.message.includes('example.com'), false);
      return true;
    }, value);
  }
  // A real address with a local-looking trick in its user part is still read by its host.
  assert.throws(() => assertLocalServices({ REDIS_URL: 'redis://localhost:x@evil.example.org:6379' }), CheckRefused);
});

test('the scrubber takes out addresses, passwords and keys, wherever they appear', () => {
  const env = { TEST_DATABASE_URL: `postgres://admin:${SECRET}@127.0.0.1:5432/bhava`, S3_SECRET_ACCESS_KEY: 'sk-abcdef12345', S3_ACCESS_KEY_ID: 'AKIA-ID-98765' };
  const scrub = makeScrub(env, ['made-up-run-secret']);
  const text = `connect ${env.TEST_DATABASE_URL} failed for ${SECRET} key sk-abcdef12345 id AKIA-ID-98765 and made-up-run-secret; other postgres://x:y@host/db`;
  const out = scrub(text);
  for (const secret of [SECRET, 'sk-abcdef12345', 'AKIA-ID-98765', 'made-up-run-secret', '127.0.0.1:5432', 'x:y@']) assert.equal(out.includes(secret), false, secret);
  assert.match(out, /failed for/);
});

// ---- the report --------------------------------------------------------------------------------------------------------

test('a report names every step in the order the list promises, with what differed, and a failed blocking step stops the rest', async () => {
  const report = createReport('rxx', { steps: ['a', 'b', 'c', 'd'], scrub: (t) => t.replace(SECRET, '***') });
  await report.step('b', async () => `fine ${SECRET}`);
  await report.step('a', async () => ({ problems: ['table orders: 3 rows in the old database, 2 in the new one', 'sequence x differs'] }), { blocking: true });
  await report.step('c', async () => 'never runs');
  const out = report.finish();
  assert.deepEqual(out.steps.map((s) => s.name), ['a', 'b', 'c', 'd']);
  assert.equal(out.ok, false);
  assert.equal(out.steps[0].detail, 'table orders: 3 rows in the old database, 2 in the new one; sequence x differs');
  assert.equal(out.steps[1].detail, 'fine ***');
  assert.deepEqual(out.steps.slice(2).map((s) => [s.ok, s.detail]), [[false, 'not run: a failed'], [false, 'not run: a failed']]);
  assert.match(out.startedAt, /^\d{4}-/);
});

test('a step that throws fails with its first line, and a skipped step is ok but marked', async () => {
  const report = createReport('rxx', { steps: ['x', 'y'] });
  await report.step('x', async () => { throw new Error('the first line\nsecond line with detail'); });
  await report.step('y', async () => ({ ok: true, skipped: true, detail: 'skipped: no docker' }));
  const out = report.finish();
  assert.deepEqual(out.steps[0], { name: 'x', ok: false, detail: 'the first line' });
  assert.deepEqual(out.steps[1], { name: 'y', ok: true, detail: 'skipped: no docker', skipped: true });
  assert.equal(out.ok, false);
  assert.equal(createReport('rxx', { steps: ['q'] }).finish().steps[0].detail, 'not run', 'a step nothing ran is never passed');
});

test('cleanup runs the closers in reverse, skips data under --keep, and reports a closer that failed', async () => {
  const order = [];
  const cleanup = createCleanup({ keep: true, signals: false });
  cleanup.add('db', async () => order.push('db'), { data: true });
  cleanup.add('proc', async () => order.push('proc'));
  cleanup.add('bad', async () => { throw new Error('x'); });
  assert.deepEqual(await cleanup.run(), ['bad']);
  assert.deepEqual(order, ['proc'], 'the process is stopped, the data is kept');
  const again = createCleanup({ signals: false });
  again.add('db', async () => order.push('db2'), { data: true });
  await again.run();
  await again.run();
  assert.equal(order.filter((o) => o === 'db2').length, 1, 'a second run does nothing');
});

// ---- the balancer ------------------------------------------------------------------------------------------------------

const listen = (handler) => new Promise((resolve) => {
  const server = http.createServer(handler);
  server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
});
const get = (port, p = '/') => new Promise((resolve) => {
  http.get({ host: '127.0.0.1', port, path: p, agent: false }, (res) => {
    const chunks = [];
    res.on('data', (c) => chunks.push(c));
    res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString() }));
  }).on('error', () => resolve({ status: 0, text: '' }));
});

test('the balancer sends requests to the servers in turn, with no stickiness, whoever asks', async () => {
  const a = await listen((req, res) => res.end('A'));
  const b = await listen((req, res) => res.end('B'));
  const lb = await startProxy({ upstreams: [a.port, b.port] });
  try {
    const seen = [];
    for (let i = 0; i < 8; i++) seen.push((await get(lb.port, `/r${i}`)).text);
    assert.deepEqual(seen, ['A', 'B', 'A', 'B', 'A', 'B', 'A', 'B']);
    assert.deepEqual(lb.counts(), [4, 4]);
    assert.ok(lb.log.every((entry) => Object.keys(entry).sort().join() === 'method,server,status'), 'only the server, method and status are kept');
  } finally {
    await lb.close();
    a.server.close();
    b.server.close();
  }
});

test('the balancer retries a refused connection and a draining 503 on the other server, takes it out, and brings it back when /readyz answers', async () => {
  let draining = true;
  const a = await listen((req, res) => {
    if (req.url === '/readyz') { res.statusCode = draining ? 503 : 200; return res.end(); }
    res.statusCode = draining ? 503 : 200;
    res.end('A');
  });
  const b = await listen((req, res) => res.end('B'));
  const lb = await startProxy({ upstreams: [a.port, b.port], probeMs: 50 });
  try {
    for (let i = 0; i < 4; i++) assert.deepEqual(await get(lb.port), { status: 200, text: 'B' });
    assert.deepEqual(lb.failures(), [], 'a draining server never made a request fail');
    assert.equal(lb.isUp(0), false);
    draining = false;
    const end = Date.now() + 3000;
    while (!lb.isUp(0) && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
    assert.equal(lb.isUp(0), true, 'back in the rotation when ready again');
    const texts = new Set();
    for (let i = 0; i < 4; i++) texts.add((await get(lb.port)).text);
    assert.deepEqual([...texts].sort(), ['A', 'B']);
    // A server that is gone: connection refused. The request goes to the other one.
    await new Promise((resolve) => a.server.close(resolve));
    for (let i = 0; i < 4; i++) assert.equal((await get(lb.port)).text, 'B');
    assert.deepEqual(lb.failures(), []);
    // Both gone: the request fails and is counted, never silently dropped.
    await new Promise((resolve) => b.server.close(resolve));
    assert.equal((await get(lb.port)).status, 502);
    assert.equal(lb.failures().length, 1);
  } finally {
    await lb.close();
  }
});

// ---- the suite comparison ----------------------------------------------------------------------------------------------

const row = (over) => ({ file: 'test/a.test.js', line: 1, column: 1, name: 't', nesting: 1, ok: true, suite: false, ...over });

test('a test that passes on the simple drivers and fails on the production ones is named; one that fails on both is told apart', () => {
  const production = [row({ name: 'one', ok: false, error: 'boom' }), row({ name: 'two', line: 2, ok: false }), row({ name: 'ok', line: 3 }), row({ name: 'suite', suite: true, ok: false, nesting: 0 })];
  const simple = [row({ name: 'one' }), row({ name: 'two', line: 2, ok: false })];
  assert.deepEqual(failures(production).map((f) => f.name), ['one', 'two']);
  const { onlyHere, onBoth } = compareRuns(production, simple);
  assert.deepEqual(onlyHere.map((f) => f.name), ['one']);
  assert.deepEqual(onBoth.map((f) => f.name), ['two']);
  assert.deepEqual(counts(production), { passed: 1, skipped: 0, failed: 2, files: 1 });
  // A file that crashed before any test ran is one failure, named by the file.
  assert.deepEqual(failures([row({ name: 'test/b.test.js', file: 'test/b.test.js', nesting: 0, ok: false, suite: false })]).map((f) => f.name), ['test/b.test.js']);
  // A skipped test is neither passed nor failed.
  assert.deepEqual(counts([row({ skipped: true }), row({ name: 'b', line: 5 })]), { passed: 1, skipped: 1, failed: 0, files: 1 });
});

test('a failed test keeps its whole assertion message on one line, so R-05 can say which check failed', () => {
  // R21-Q05: the reporter kept the first line only, and an assertion with its own message has its values on the lines after it.
  let err;
  try {
    assert.deepEqual(['Q-05 peak memory postgres: 600 vs 512 MB'], [], 'every check passes');
  } catch (e) {
    err = e;
  }
  const line = errorLine({ cause: err });
  assert.match(line, /^every check passes /);
  assert.match(line, /Q-05 peak memory postgres: 600 vs 512 MB/);
  assert.doesNotMatch(line, /\n/);
  assert.equal(errorLine({ message: 'x'.repeat(ERROR_CHARS + 50) }).length, ERROR_CHARS);
  assert.equal(errorLine(undefined), '');
});

test('a test that failed on the production drivers and has no result on the simple ones is reported as such, with its note, not as failing there too', () => {
  // R29-R05-SOLO: C-09's full-volume test is skipped without real Postgres; the report said it failed on the simple drivers too.
  const production = [row({ name: 'c09', ok: false, error: 'timed out' }), row({ name: 'gone', line: 2, ok: false }), row({ name: 'both', line: 3, ok: false })];
  const simple = [row({ name: 'c09', skipped: true }), row({ name: 'both', line: 3, ok: false })];
  const { onlyHere, onBoth, notThere } = compareRuns(production, simple);
  assert.deepEqual(onlyHere, []);
  assert.deepEqual(onBoth.map((f) => f.name), ['both']);
  assert.deepEqual(notThere.map((f) => [f.name, f.note]), [['c09', 'it is skipped on the simple drivers'], ['gone', 'it did not run on the simple drivers']]);
  const line = notThereLine(notThere, (f) => ` (${f.error})`);
  assert.match(line, /^2 tests fail on the production drivers and have no result on the simple drivers to compare: /);
  assert.match(line, /test\/a\.test\.js "c09" \[it is skipped on the simple drivers\] \(timed out\)/);
  assert.match(line, /"gone" \[it did not run on the simple drivers\]/);
  assert.doesNotMatch(line, /simple drivers too/);
});

// ---- R-05 drops only the databases its own suite made ------------------------------------------------------------------

test('R-05 drops only the test databases its own suite made, never those of another process on the same server', () => {
  // R30-CONN: readiness.test.js runs R-05 inside the suite, on the suite's Postgres server, while other test files run beside it.
  // Its cleanup dropped every test database made since it started, WITH (FORCE): store.test.js lost its database mid-test (57P01).
  const run = newTestDbRun();
  assert.match(run, /^[0-9a-f]{8}$/);
  const other = newTestDbRun();
  assert.notEqual(other, run);
  const settings = productionSettings({ TEST_DATABASE_URL: 'postgres://u@127.0.0.1/x' }, { reduced: true, testDbRun: run });
  assert.equal(settings.TEST_DB_RUN, run, 'the suite is told the run\'s name');
  const mine = [testDatabaseName(settings.TEST_DB_RUN), testDatabaseName(settings.TEST_DB_RUN)];
  const beside = [testDatabaseName(''), testDatabaseName(other), `t_tpl_${'a'.repeat(20)}`, `t_tpl_${'a'.repeat(20)}_wip`, 'bhava_r06_1234abcd', 'postgres'];
  assert.deepEqual(runTestDatabases([...beside, ...mine], run), mine);
  assert.deepEqual(runTestDatabases(beside, run), [], 'a database made by another test process (or another run) is left alone');
  assert.throws(() => runTestDatabases(beside, ''), /8 lowercase hex/);
  assert.throws(() => testDatabaseName('x; DROP'), /TEST_DB_RUN/);
  assert.match(testDatabaseName(''), /^t_[0-9a-f]{32}$/);
});

// ---- files with a wall-clock-limited full-volume test run alone ------------------------------------------------------

/** runSplit with a runner that records each run and answers with one passing row per file. */
async function recordSplit(files, { concurrency = 4, timeoutMs = 600_000, answer, clock } = {}) {
  const calls = [];
  const result = await runSplit({
    files, resultFile: path.join('w', 'production.jsonl'), concurrency, timeoutMs, cwd: '.', env: {},
    now: clock,
    run: async (opts) => {
      calls.push(opts);
      return answer ? answer(opts, calls.length) : { code: 0, timedOut: false, rows: opts.patterns.map((f) => row({ file: f, name: f })), stderr: '' };
    },
  });
  return { calls, result };
}

test('SOLO_FILES holds C-09\'s full-volume test file, and each listed file is a server test file in exactly one shard', () => {
  assert.ok(SOLO_FILES.includes('test/p1/spec-p1/budgets.test.js'));
  for (const f of SOLO_FILES) {
    const shards = Array.from({ length: SHARDS.node }, (_, i) => i + 1).filter((k) => shardFiles('node', `${k}/${SHARDS.node}`).includes(f));
    assert.equal(shards.length, 1, `${f} is in shards ${shards.join(', ') || 'none'}`);
  }
  // Named either way (./ or backslashes), a listed file is still taken out of the shared run.
  assert.deepEqual(soloSplit(['./test/p1/spec-p1/budgets.test.js', 'test\\p1\\spec-p1\\budgets.test.js', 'test/x.test.js']), { together: ['test/x.test.js'], alone: ['./test/p1/spec-p1/budgets.test.js', 'test\\p1\\spec-p1\\budgets.test.js'] });
});

test('R-05 runs every file of every shard exactly once, with SOLO_FILES alone at concurrency 1 after the others', async () => {
  const sets = [...Array.from({ length: SHARDS.node }, (_, i) => shardFiles('node', `${i + 1}/${SHARDS.node}`)), testCiFiles()];
  for (const files of sets) {
    const { calls, result } = await recordSplit(files);
    const ran = calls.flatMap((c) => c.patterns);
    assert.deepEqual([...ran].sort(), [...files].sort(), 'every file of the shard runs');
    assert.equal(new Set(ran).size, ran.length, 'no file runs twice');
    const solo = files.filter((f) => SOLO_FILES.includes(f));
    for (const c of calls) if (c.patterns.some((f) => SOLO_FILES.includes(f))) assert.equal(c.concurrency, 1, 'a listed file runs alone');
    if (solo.length) {
      assert.equal(calls.length, files.length > solo.length ? 2 : 1);
      assert.deepEqual(calls.at(-1).patterns, solo, 'the listed files run last, on their own');
      assert.equal(calls.at(-1).resultFile, aloneFile(path.join('w', 'production.jsonl')));
      assert.notEqual(calls.at(-1).resultFile, calls[0].resultFile);
    } else {
      assert.equal(calls.length, 1);
      assert.equal(calls[0].concurrency, 4);
    }
    // Both runs' results are counted together.
    assert.deepEqual(result.rows.map((r) => r.file).sort(), [...files].sort());
    assert.deepEqual(result.runs.flatMap((r) => r.files).sort(), [...files].sort());
  }
  // The whole suite holds every listed file once, and the shards together are exactly the server's files.
  const all = Array.from({ length: SHARDS.node }, (_, i) => shardFiles('node', `${i + 1}/${SHARDS.node}`)).flat();
  assert.equal(new Set(all).size, all.length);
  for (const f of SOLO_FILES) assert.equal(all.filter((g) => g === f).length, 1);
});

test('runSplit merges the two runs: failures, exit code and output of both, and one deadline for both', async () => {
  const files = ['test/x.test.js', 'test/p1/spec-p1/budgets.test.js'];
  // The listed file fails: its failure is in the merged result, with its exit code.
  const answer = (opts, n) => (n === 1
    ? { code: 0, timedOut: false, rows: [row({ file: 'test/x.test.js', name: 'x' })], stderr: 'first' }
    : { code: 1, timedOut: false, rows: [row({ file: 'test/p1/spec-p1/budgets.test.js', name: 'c09', ok: false, error: 'timed out' })], stderr: 'second' });
  let t = 0;
  const { calls, result } = await recordSplit(files, { timeoutMs: 1000, answer: (o, n) => { t += 300; return answer(o, n); }, clock: () => t });
  assert.equal(result.code, 1);
  assert.equal(result.timedOut, false);
  assert.deepEqual(failures(result.rows).map((f) => f.name), ['c09']);
  assert.deepEqual(counts(result.rows), { passed: 1, skipped: 0, failed: 1, files: 2 });
  assert.equal(result.stderr, 'first\nsecond');
  assert.equal(calls[1].timeoutMs, 700, 'the second run gets what is left of the deadline');
  // The first run used the whole deadline: the listed file does not start and the result says the suite timed out.
  t = 0;
  const late = await recordSplit(files, { timeoutMs: 1000, answer: (o, n) => { t += 1000; return answer(o, n); }, clock: () => t });
  assert.equal(late.calls.length, 1);
  assert.equal(late.result.timedOut, true);
  // The first run timed out: the second does not start.
  const cut = await recordSplit(files, { answer: () => ({ code: null, timedOut: true, rows: [], stderr: '' }) });
  assert.equal(cut.calls.length, 1);
  assert.equal(cut.result.timedOut, true);
});

test('the git state sees a changed file, a new file under src and a moved commit, and names them', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chk-git-'));
  try {
    const git = (...args) => execFileSync('git', args, { cwd: dir, stdio: 'ignore', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });
    git('init', '-q');
    fs.mkdirSync(path.join(dir, 'src'));
    fs.writeFileSync(path.join(dir, 'src', 'a.js'), 'one');
    git('add', '.');
    git('commit', '-qm', 'one');
    const before = gitState(dir);
    assert.deepEqual(sourceChanges(before, gitState(dir)), []);
    fs.writeFileSync(path.join(dir, 'src', 'a.js'), 'two');
    fs.writeFileSync(path.join(dir, 'src', 'new.js'), 'x');
    const changes = sourceChanges(before, gitState(dir));
    assert.deepEqual(changes.sort(), ['src/a.js was added or changed', 'src/new.js was added or changed']);
    git('commit', '-qam', 'two');
    assert.ok(sourceChanges(before, gitState(dir)).includes('the commit moved'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---- the data-move comparison ------------------------------------------------------------------------------------------

const snap = (rows, checksum, tenants = { 1: { rows: 2, checksum: 'a' } }) => ({
  tables: { orders: { keys: ['id'], tenantColumn: 'tenant_id', whole: { rows, checksum }, tenants } },
  tenantIds: [1], sequences: {}, grants: [], security: { tables: [], policies: [] },
});

test('a count difference and a checksum difference are named by table and business, and sorted into their own steps', () => {
  assert.deepEqual(compareSnapshots(snap(2, 'x'), snap(2, 'x')), { counts: [], checksums: [] });
  const moved = compareSnapshots(snap(2, 'x'), snap(1, 'x', { 1: { rows: 1, checksum: 'a' } }));
  assert.deepEqual(moved.checksums, []);
  assert.deepEqual(moved.counts, ['table orders: 2 rows in the old database, 1 in the new database', 'table orders, business 1: 2 rows in the old database, 1 in the new database']);
  const changed = compareSnapshots(snap(2, 'x'), snap(2, 'y', { 1: { rows: 2, checksum: 'b' } }));
  assert.deepEqual(changed.counts, []);
  assert.equal(changed.checksums.length, 2);
  assert.ok(changed.checksums.every((l) => /orders/.test(l) && /different checksum/.test(l)));
  assert.equal(classifyDifference('files, business 3: a.png is in the source but was never copied'), 'files');
  assert.equal(classifyDifference('sequence orders_id_seq: 5 in the source, 4 after restore'), 'counts');
});

test('only configuration may differ between the old and the new setup: a secret or a domain that changed is named', () => {
  const old = { DATABASE_URL: 'a', PORT: '1', STORAGE_DRIVER: 'local', STORAGE_DIR: '/x', DATA_KEY: 'k', PLATFORM_DOMAIN: 'shops.example', SESSION_SECRET: 's' };
  const moved = { ...old, DATABASE_URL: 'b', PORT: '2', STORAGE_DRIVER: 's3', S3_BUCKET: 'nb', QUEUE_DRIVER: 'redis', REDIS_URL: 'r' };
  delete moved.STORAGE_DIR;
  const ok = configDifference(old, moved);
  assert.deepEqual(ok.unexpected, []);
  assert.ok(ok.changed.includes('S3_BUCKET') && ok.changed.includes('STORAGE_DIR'));
  const bad = configDifference(old, { ...moved, DATA_KEY: 'other', PLATFORM_DOMAIN: 'x.example', NEW_FEATURE: '1' });
  assert.deepEqual(bad.unexpected, ['DATA_KEY', 'NEW_FEATURE', 'PLATFORM_DOMAIN']);
  assert.equal(JSON.stringify(bad).includes('other'), false, 'names only, never a value');
});

test('the steps each check reports are the steps the list in tools/readiness/index.mjs promises, in the same order', async () => {
  const { STEPS } = await import('../../../tools/prod-checks/steps.mjs');
  const { READINESS_CHECKS } = await import('../../../tools/readiness/index.mjs');
  for (const [name, spec] of Object.entries(READINESS_CHECKS)) assert.deepEqual([...STEPS[name]], [...spec.steps], name);
});
