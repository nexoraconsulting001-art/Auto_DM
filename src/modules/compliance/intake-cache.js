import { AsyncLocalStorage } from 'node:async_hooks';
import { tenantId } from '../../tenancy.js';

/**
 * Reads that intake makes again for every event, kept for one slice of one business's events (inbound.drain: at most a
 * few dozen events, seconds). Without it each comment read the same account row three times over (the comment's time, the
 * person's name, the job's creation) and the business's own ids once more.
 *
 * Only intake reads through it. Whatever decides a send reads fresh: send() and the queue's processJob run outside any
 * slice (outsideIntake), so the gate at send time never sees a cached account, token or status. A job created from a
 * cached status that has changed since is decided again, fresh, when it is sent.
 */
const slice = new AsyncLocalStorage();

/** Runs fn as one slice of intake, with its own empty cache. */
export const intakeSlice = (fn) => slice.run(new Map(), fn);

/** Runs fn with no cache, even when it is called from inside a slice (a consumer that sends at once). */
export const outsideIntake = (fn) => slice.run(null, fn);

/** load() once per slice for this business and key; outside a slice, every time. A failed load is not kept. */
export function sliceCached(key, load) {
  const memo = slice.getStore();
  if (!memo) return load();
  const full = `${tenantId()}\n${key}`;
  if (!memo.has(full)) {
    const loading = Promise.resolve().then(load);
    memo.set(full, loading);
    loading.catch(() => memo.delete(full));
  }
  return memo.get(full);
}

/** A business's Instagram account or Facebook Page with its token, as the repos read it: one read per slice, whoever asks. */
export const sliceAccount = (channel, accountId, load) => sliceCached(`account:${channel}:${accountId}`, load);
