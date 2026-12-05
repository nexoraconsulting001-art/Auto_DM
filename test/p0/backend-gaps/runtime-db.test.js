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
