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
 *   live()                   the names of the loops not stopped yet, or with a turn still in flight (none once stop() resolved)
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
  const add = (set, name, fn, source) => {
    if (typeof fn !== 'function') throw new Error(`Background work "${name}" needs its function`);
    const entry = { name, fn, source };
    set.add(entry);
    return () => set.delete(entry);
  };
  return {
    loop: (name, source) => add(loops, name, source?.stop, source),
    batch: (name, { flush }) => add(batches, name, flush),
    stop: () => settleAll(loops, 'stop'),
    flush: () => settleAll(batches, 'flush'),
    names: () => ({ loops: [...loops].map((e) => e.name), batches: [...batches].map((e) => e.name) }),
    // A kicker says itself whether it stopped and has a turn in flight; any other loop is live until its stop() has resolved.
    live: () => [...loops].filter((e) => ('stopped' in Object(e.source) ? !e.source.stopped || e.source.running : !e.ended)).map((e) => e.name),
  };
}

/**
 * Ends the background work of every platform a process built, in the drain's order (src/server.js, src/worker.js): every loop
 * stops (no new turn; the turn in flight ends), then `between()` runs, then every batch is written. `between` is where a worker's
 * queue closes, as in the worker's drain, so a job still running records its metrics before the batches are written.
 *
 * For a process that builds platforms without the signal drain (the test worlds, the simulator's world: a web platform and a
 * worker's, each with its own background): call it before the queues, the analytics store and the database close. Without it
 * the worker's notify poll went on every 5 s after the world's database had closed, failing with "Cannot use a pool after
 * calling end", for the rest of the run (R15-BG-1). A platform given twice, or a copy of one ({ ...platform }), is ended once.
 * Everything runs whatever failed before it; then it rejects with the first failure (an AggregateError for more than one).
 */
export async function endBackgrounds(platforms, { between = null } = {}) {
  const backgrounds = [...new Set(platforms.map((p) => p?.background).filter(Boolean))];
  const failures = [];
  const settle = async (runs) => {
    for (const result of await Promise.allSettled(runs)) if (result.status === 'rejected') failures.push(result.reason);
  };
  await settle(backgrounds.map((b) => b.stop()));
  if (between) await settle([Promise.resolve().then(between)]);
  await settle(backgrounds.map((b) => b.flush()));
  if (failures.length === 1) throw failures[0];
  if (failures.length) throw new AggregateError(failures, `ending background work failed ${failures.length} times`);
}

/** Runs every entry's function at once and waits for all; one that fails does not stop the others. */
async function settleAll(entries, what) {
  const list = [...entries];
  const results = await Promise.allSettled(list.map((entry) => Promise.resolve().then(() => entry.fn())));
  list.forEach((entry, i) => { entry.ended ||= results[i].status === 'fulfilled'; });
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
