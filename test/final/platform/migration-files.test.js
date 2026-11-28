import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { migrationFiles } from '../../../src/db/migration-files.js';
import { checkMigrations } from '../../../tools/gate-lib.mjs';

// 001..999 are used up, so migrations go on from 1000. As text "1000_" sorts before "999_", which would run a new migration
// before the ones it builds on, and the old /^\d{3}_/ filter skipped 4-digit files altogether.
function dirWith(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mig-'));
  for (const f of files) fs.writeFileSync(path.join(dir, f), '-- test\n');
  return dir;
}

test('4-digit migrations run after 999, in number order, and keep their exact version', () => {
  const dir = dirWith(['1000_next.sql', '999_last_three.sql', '001_first.sql', '1001_after.sql', 'notes.md', '12_bad.sql']);
  assert.deepEqual(migrationFiles(dir), [
    { file: '001_first.sql', version: '001' },
    { file: '999_last_three.sql', version: '999' },
    { file: '1000_next.sql', version: '1000' },
    { file: '1001_after.sql', version: '1001' },
  ]);
});

test('the shipped migrations keep their 3-digit versions and their order', () => {
  const shipped = migrationFiles(path.join(import.meta.dirname, '../../../src/db/migrations'));
  assert.ok(shipped.length > 100);
  for (const { file, version } of shipped) assert.ok(file.startsWith(`${version}_`));
  const numbers = shipped.map((m) => Number(m.version));
  assert.deepEqual(numbers, [...numbers].sort((a, b) => a - b));
});

test('the gate refuses two files with the same number, 0999 and 999 included', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-'));
  const dir = path.join(root, 'src', 'db', 'migrations');
  fs.mkdirSync(dir, { recursive: true });
  for (const f of ['999_a.sql', '0999_b.sql', '1000_c.sql']) fs.writeFileSync(path.join(dir, f), '-- test\n');
  const { problems } = checkMigrations(root);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /Duplicate migration number 0?999: .*0999_b\.sql.*999_a\.sql/);
});
