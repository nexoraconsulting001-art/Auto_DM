// Postgres is the only runtime database; the built-in one needs an explicit opt-in.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MIGRATIONS_DIR, openDb, openRuntimeDb } from '../../../src/db/index.js';
import { migrationFiles } from '../../../src/db/migration-files.js';
import { repoRoot } from './support.js';

const refused = /DATABASE_URL is required/;

for (const entry of ['src/server.js', 'src/worker.js']) {
  test(`${entry} refuses to start without DATABASE_URL`, () => {
    const run = spawnSync(process.execPath, [entry], {
      cwd: repoRoot,
      encoding: 'utf8',
      timeout: 90_000,
      env: { ...process.env, DATABASE_URL: '', NODE_ENV: 'production', ALLOW_PGLITE: '' },
    });
    assert.equal(run.status, 1, run.stderr);
    assert.match(run.stderr, refused);
  });
}

test('without DATABASE_URL only NODE_ENV=test or ALLOW_PGLITE=1 opens the built-in database', async () => {
  const config = { databaseUrl: '', dataDir: undefined };
  await assert.rejects(openRuntimeDb(config, {}), refused);
  await assert.rejects(openRuntimeDb(config, { NODE_ENV: 'production' }), refused);
  await assert.rejects(openRuntimeDb(config, { ALLOW_PGLITE: '0' }), refused);
  await assert.rejects(openRuntimeDb(config, { ALLOW_PGLITE: 'true' }), refused);
  for (const env of [{ NODE_ENV: 'test' }, { ALLOW_PGLITE: '1' }]) {
    const db = await openRuntimeDb(config, env);
    assert.equal(db.kind, 'pglite');
    // A process that opens its database applies the migrations itself: nothing has to be run by hand first.
    const applied = await db.platform.query('SELECT version FROM schema_migrations');
    assert.equal(applied.length, migrationFiles(MIGRATIONS_DIR).length);
    await db.close();
  }
});

test('the built-in database gives every type, arrays included, the value PGlite itself gives (its parser table is kept short, R21-C09)', async () => {
  const sql = `SELECT 1::int2 AS i2, 2::int4 AS i4, 3::int8 AS i8, 9007199254740993::int8 AS big, 1.5::float4 AS f4, 2.25::float8 AS f8,
      12.34::numeric AS num, 'x'::text AS t, 'y'::varchar AS v, 'z'::char(2) AS c, 'n'::name AS nm, 7::oid AS o, true AS b,
      '{"a":[1,"x"]}'::json AS j, '{"b":{"c":null}}'::jsonb AS jb, '2026-01-02'::date AS d, '2026-01-02 03:04:05.678+00'::timestamptz AS tz,
      '2026-01-02 03:04:05'::timestamp AS ts, '1 day 02:00'::interval AS iv, 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11'::uuid AS u,
      ARRAY[1, 2]::int2[] AS a2, ARRAY[1, NULL, 3]::int4[] AS a4, ARRAY[9007199254740993]::int8[] AS a8, ARRAY[1.5]::float8[] AS af,
      ARRAY[1.25]::numeric[] AS anum, ARRAY['a', 'b,c', 'd"e', NULL]::text[] AS at, ARRAY['v']::varchar[] AS av, ARRAY['n']::name[] AS an,
      ARRAY[true, false] AS ab, ARRAY['{"a":1}'::json] AS aj, ARRAY['{"b":[2]}'::jsonb] AS ajb, ARRAY['2026-01-02'::date] AS ad,
      ARRAY['2026-01-02 03:04:05+00'::timestamptz] AS atz, ARRAY['2026-01-02 03:04:05'::timestamp] AS ats, ARRAY['1 hour'::interval] AS aiv,
      ARRAY['a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11'::uuid] AS au, ARRAY[7]::oid[] AS ao, ARRAY['((0,0),(1,1))'::box, '((2,2),(3,3))'::box] AS abox,
      ARRAY[ARRAY[1, 2], ARRAY[3, 4]] AS nested, '{}'::int4[] AS empty, '1 2'::int2vector AS vec`;
  const { PGlite } = await import('@electric-sql/pglite');
  const reference = new PGlite();
  const db = await openDb({ migrate: false });
  try {
    const [expected] = (await reference.query(sql)).rows;
    const [got] = await db.platform.query(sql);
    assert.deepEqual(got, expected);
    assert.deepEqual(got.nested, [[1, 2], [3, 4]], 'an int array is parsed, not left as text');
  } finally {
    await db.close();
    await reference.close();
  }
});

test('the built-in database makes a data folder that is not there yet, gives bytea as a Buffer, and lets the event loop turn before each statement', async () => {
  const top = path.join(os.tmpdir(), `bhava-pglite-${crypto.randomUUID()}`);
  const db = await openDb({ dataDir: path.join(top, 'nested', 'data'), migrate: false });
  try {
    let turned = false;
    setImmediate(() => { turned = true; });
    const [row] = await db.query(`SELECT decode('0102ff', 'hex') AS b`);
    assert.ok(turned, 'a statement ran before the event loop could turn');
    assert.ok(Buffer.isBuffer(row.b), 'bytea is not a Buffer');
    assert.deepEqual([...row.b], [1, 2, 255]);
  } finally {
    await db.close();
    fs.rmSync(top, { recursive: true, force: true });
  }
});
