// The pg queue's result write is fenced to the claim that ran the job (LEASE-FENCE). A worker whose lease ran out may
// still be inside its handler when the stale sweep hands the job on; when it finally returns, it must not overwrite the
// result of the claim that now holds the job, and it must not bring back a job the sweep marked 'unknown'.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createQueue } from '../../../src/platform/queue.js';
import { openTestDb } from '../../helpers.js';

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const settings = { queueDriver: 'pg', queuePollMs: 5, queueLeaseMs: 150 };
const QUEUE = 'fence.test';

/** A handler that waits until released, then returns or throws. */
function gate() {
  let release;
  const opened = new Promise((resolve) => { release = resolve; });
  return {
    handler: async () => {
      const outcome = await opened;
      if (outcome === 'throw') throw new Error('late failure');
    },
    release,
  };
}

async function jobRow(db, id) {
  const [row] = await db.platform.query('SELECT status, attempts, locked_by IS NOT NULL AS held FROM jobs WHERE id = $1', [Number(id)]);
  return row;
}

for (const outcome of ['return', 'throw']) {
  test(`a worker that lost its lease and then ${outcome === 'return' ? 'finishes' : 'throws'} leaves the new claim's job running`, async () => {
    const db = await openTestDb();
    const a = createQueue(settings, { db });
    const b = createQueue(settings, { db });
    try {
      const id = await a.enqueue(QUEUE, {}, { retryInFlight: true });
      const slow = gate();
      const first = a.drain(QUEUE, slow.handler); // claims attempt 1, then hangs past its lease
      await pause(300);
      const second = gate();
      const reclaimed = b.drain(QUEUE, second.handler); // sweeps the stale claim and claims attempt 2
      await pause(50);
      assert.deepEqual(await jobRow(db, id), { status: 'running', attempts: 2, held: true }, 'the second worker holds the job');

      slow.release(outcome);
      await first;
      assert.deepEqual(await jobRow(db, id), { status: 'running', attempts: 2, held: true }, 'the lost claim wrote nothing');

      second.release('return');
      await reclaimed;
      assert.equal((await jobRow(db, id)).status, 'done', 'the claim that holds the job writes its result');
    } finally {
      await a.close();
      await b.close();
      await db.close();
    }
  });
}

test('a worker whose job was swept to unknown cannot bring it back by throwing late', async () => {
  const db = await openTestDb();
  const a = createQueue(settings, { db });
  try {
    const id = await a.enqueue(QUEUE, {}, { retryInFlight: false, maxAttempts: 5 });
    const slow = gate();
    const first = a.drain(QUEUE, slow.handler);
    await pause(300);
    await a.recoverStale(); // not safe to rerun: the sweep marks it unknown
    assert.equal((await jobRow(db, id)).status, 'unknown');

    slow.release('throw');
    await first;
    assert.deepEqual(await jobRow(db, id), { status: 'unknown', attempts: 1, held: false }, 'still unknown, never queued to run again');
  } finally {
    await a.close();
    await db.close();
  }
});
