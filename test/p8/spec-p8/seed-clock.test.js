// R28-SEED: loading a sample business twice changes nothing, whatever the minute it runs in. The loader waits for the worker
// (the payment account's verification, the pickup address) and each wait ran the worker's whole schedule, so whatever the real
// clock said was due ran too: on CI an account's first insights backfill (due at its own minute of the hour) fell inside the
// second run and wrote 30 days of insight_daily and meta_account_daily rows and the Meta call events (seed.test.js Q-01, "no
// table grew"). The load now makes the account's insights polls itself and runs none. Here every poll is made due before the
// second load, so the clock is no longer a matter of luck.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { seedShowcase } from '../../../scripts/showcase.js';
import { openTestDb } from '../../helpers.js';
import { showcase } from './support.js';

let db;
after(() => db?.close());

test('Q-01: a second load of a business runs none of the work its insights polls have due', { timeout: 540_000 }, async () => {
  db = await openTestDb();
  const businesses = showcase().slice(0, 1);
  await seedShowcase({ db, businesses });
  const polls = await db.platform.query('SELECT count(*)::int AS n FROM insight_polls');
  assert.ok(polls[0].n > 0, "the load made the business's insights polls");
  await db.platform.query(`UPDATE insight_polls SET next_due_at = now() - interval '1 minute' WHERE stopped_at IS NULL`);
  const count = async () => {
    const out = {};
    for (const table of ['insight_daily', 'meta_account_daily', 'events', 'insight_media']) out[table] = (await db.platform.query(`SELECT count(*)::int AS n FROM ${table}`))[0].n;
    out.pollsStarted = (await db.platform.query('SELECT count(*)::int AS n FROM insight_polls WHERE last_started_at IS NOT NULL'))[0].n;
    return out;
  };
  const before = await count();
  const [second] = await seedShowcase({ db, businesses });
  assert.deepEqual(Object.entries(second.created).filter(([, n]) => n !== 0), [], 'the second load creates nothing');
  assert.deepEqual(await count(), before, 'and runs none of the insights work that was due');
});
