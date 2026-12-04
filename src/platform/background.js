/**
 * The work a process starts on its own, beside its requests and jobs (R13-CRASH-2): the in-process runs of the order event
 * bus, notify and the webhook drains (each a kick, and a poll in the worker), and the batches that write a moment later
 * (ops-metrics events, Reach Guard's call counts). Every one of them uses the database or the analytics store, so on
 * shutdown they must end before those close: a run still going when the pool ends fails with "Cannot use a pool after
 * calling end", and a batch not yet written is lost. createPlatform() makes one per process, `platform.background`.
 *
 *   loop(name, { stop })     a loop: stop() takes no new turn and resolves once the turn in flight has ended
 *   batch(name, { flush })   a batch: flush() writes what is waiting now and resolves once every write it started has ended
 *   await stop()             stops every loop, side by side; rejects naming the ones whose stop failed, after all have ended
 *   await flush()            flushes every batch, the same way
 *
 * The drain runs stop() after the requests in flight have finished and flush() after stop() (a run records metrics), and
 * closes Redis, ClickHouse and the database only after both (src/server.js, src/worker.js).
 *
 * createKicker() is the one way a loop runs in this process: kick() asks for a turn soon (one at a time; a kick during a turn
 * asks for one more), every(ms) polls, stop() ends it. A turn is handed `stopping()`, true once stop() was called, so a
 * long drain ends between passes instead of running on to the deadline.
 */
export function createBackground() {
  const loops = new Set();
  const batches = new Set();
  const add = (set, name, fn) => {
    if (typeof fn !== 'function') throw new Error(`Background work "${name}" needs its function`);
    const entry = { name, fn };
    set.add(entry);
    return () => set.delete(entry);
  };
  return {
    loop: (name, { stop }) => add(loops, name, stop),
    batch: (name, { flush }) => add(batches, name, flush),
    stop: () => settleAll(loops, 'stop'),
    flush: () => settleAll(batches, 'flush'),
    names: () => ({ loops: [...loops].map((e) => e.name), batches: [...batches].map((e) => e.name) }),
  };
}

/** Runs every entry's function at once and waits for all; one that fails does not stop the others. */
async function settleAll(entries, what) {
  const list = [...entries];
  const results = await Promise.allSettled(list.map((entry) => Promise.resolve().then(() => entry.fn())));
  const failed = list.filter((_entry, i) => results[i].status === 'rejected').map((entry) => entry.name);
  if (failed.length) throw Object.assign(new Error(`background ${what} failed: ${failed.join(', ')}`), { code: `background_${what}_failed`, failed });
}

/**
 * A loop of `turn(stopping)` runs. `soon` is how a kick starts its turn: 'immediate' after a turn of the event loop (the order
 * event bus and notify, so a kick from inside a transaction's commit runs after it), 'now' at once (the webhook drains).
 * `onError(err)` hears a turn that threw; the loop goes on with the next kick. `background` and `name` register it.
 */
export function createKicker(turn, { onError, soon = 'immediate', background = null, name = 'loop' } = {}) {
  const timers = new Set();
  let running = null;
  let again = false;
  let stopped = false;
  const stopping = () => stopped;

  function kick() {
    if (stopped) return Promise.resolve();
    if (running) {
      again = true;
      return running;
    }
    const start = soon === 'now' ? Promise.resolve() : new Promise((resolve) => { setImmediate(resolve); });
    running = start
      .then(async () => {
        do {
          again = false;
          if (stopped) break;
          await turn(stopping);
        } while (again);
      })
      .catch((err) => onError?.(err))
      .finally(() => {
        running = null;
      });
    return running;
  }

  /** Kicks every `ms` (unref'd, so it never holds a process open); returns its own stop. */
  function every(ms) {
    if (stopped) return () => {};
    const timer = setInterval(kick, ms);
    timer.unref?.();
    timers.add(timer);
    return () => {
      clearInterval(timer);
      timers.delete(timer);
    };
  }

  /** No new turn from here on; resolves once the turn in flight has ended. */
  async function stop() {
    stopped = true;
    for (const timer of timers) clearInterval(timer);
    timers.clear();
    while (running) await running;
  }

  const kicker = {
    kick,
    every,
    stop,
    get running() {
      return running;
    },
    get stopped() {
      return stopped;
    },
  };
  background?.loop(name, kicker);
  return kicker;
}
