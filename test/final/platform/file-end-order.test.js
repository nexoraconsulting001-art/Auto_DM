// R25-CH: a test file's end (test/helpers.js) drops the databases its apps used, and node:test runs that hook before the file's
// own after() hooks, as it was registered first. On the CI production profile the app of test/p7/signup-plans/plans.test.js was
// still live when its ClickHouse database was dropped: its ops-metrics batch wrote then, and its first write made the events
// table in the database being dropped (DATABASE_NOT_EMPTY). Here the file runs on its own against a stand-in ClickHouse that
// records every statement: what the app still had to write must arrive, and only then the DROP, with nothing after it.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../../..');

test('the file\'s end writes what an app still has to write to ClickHouse before it drops the analytics database', async (t) => {
  const statements = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const url = new URL(req.url, 'http://x');
      statements.push({ sql: url.searchParams.get('query').replace(/\s+/g, ' ').trim(), database: url.searchParams.get('database'), body });
      res.end('');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const env = { ...process.env, ANALYTICS_DRIVER: 'clickhouse', CLICKHOUSE_URL: `http://127.0.0.1:${server.address().port}`, CLICKHOUSE_DB: 'bhava' };
  for (const name of ['TEST_DATABASE_URL', 'REDIS_URL', 'QUEUE_DRIVER', 'CACHE_DRIVER', 'NODE_TEST_CONTEXT']) delete env[name];
  const run = await new Promise((resolve) => {
    execFile(process.execPath, ['--import', './tools/net-guard.mjs', '--test', '--test-reporter=tap', 'test/final/platform/fixtures/file-end-order.fixture.js'], { cwd: root, env, timeout: 120_000 }, (error, stdout, stderr) => resolve({ code: error ? error.code ?? 1 : 0, stdout, stderr }));
  });
  assert.equal(run.code, 0, `the fixture file failed:\n${run.stdout}\n${run.stderr}`);

  const drops = statements.map((s, i) => [s, i]).filter(([s]) => /^DROP DATABASE/.test(s.sql));
  assert.equal(drops.length, 1, JSON.stringify(statements.map((s) => s.sql)));
  const [drop, dropAt] = drops[0];
  const database = /^DROP DATABASE IF EXISTS (\w+)$/.exec(drop.sql)?.[1];
  assert.match(database, /^bhava_t[0-9a-f]{32}$/, 'the app\'s own analytics database is the one dropped');
  assert.equal(dropAt, statements.length - 1, `nothing reaches ClickHouse after the DROP: ${JSON.stringify(statements.slice(dropAt).map((s) => s.sql))}`);
  const flushed = statements.findIndex((s) => s.database === database && /^INSERT INTO events/.test(s.sql) && s.body.includes('probe.flushed'));
  assert.ok(flushed !== -1 && flushed < dropAt, 'the batch the app still had is written before its database is dropped');
  const table = statements.findIndex((s) => s.database === database && /^CREATE TABLE IF NOT EXISTS events/.test(s.sql));
  assert.ok(table !== -1 && table < dropAt, 'the events table it made is made before the DROP');
});
