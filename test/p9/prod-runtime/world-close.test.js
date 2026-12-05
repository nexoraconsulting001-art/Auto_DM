// R15-BG-1: a test world closed its database while the background work of its platforms went on. The worker's notifications
// poll (started by registerJobs) ran every 5 s for the rest of the CI job against the closed pool: "notify.alerts_failed /
// reports_failed / fan_out_failed / send_failed: Cannot use a pool after calling end on the pool". The production server and
// worker stop their loops and write their batches before anything closes (src/server.js, src/worker.js); the worlds now do
// the same through endBackgrounds() (src/platform/background.js), and these checks hold them to it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createBackground, createKicker, endBackgrounds } from '../../../src/platform/background.js';
import { setLogSink } from '../../../src/platform/log.js';
import { startApp } from '../../helpers.js';
import { openP2World } from '../../p2/spec-p2/support.js';

const POLL_MS = 100;

/** Everything logged above info, and everything that escaped, while `fn` runs. */
async function problemsDuring(fn) {
  const problems = [];
  const onEscape = (err) => problems.push(`escaped: ${String(err?.message ?? err)}`);
  process.on('unhandledRejection', onEscape);
  process.on('uncaughtException', onEscape);
  setLogSink((line, level) => {
    if (level === 'info' || level === 'debug') return;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      entry = { msg: line };
    }
    problems.push(`${entry.msg} ${JSON.stringify(entry.err?.message ?? entry.code ?? entry.error ?? '')}`);
  });
  try {
    await fn();
  } finally {
    setLogSink((line, level) => (level === 'error' ? process.stderr : process.stdout).write(`${line}\n`));
    process.off('unhandledRejection', onEscape);
    process.off('uncaughtException', onEscape);
  }
  return problems;
}

test('R15-BG-1: endBackgrounds stops every loop, runs `between`, then writes every batch, each platform once', async () => {
  const order = [];
  const one = createBackground();
  const two = createBackground();
  one.loop('one.loop', { stop: async () => { order.push('stop one'); } });
  two.loop('two.loop', { stop: async () => { order.push('stop two'); } });
  one.batch('one.batch', { flush: async () => { order.push('flush one'); } });
  two.batch('two.batch', { flush: async () => { order.push('flush two'); } });
  const platform = { background: one };
  // The same platform twice, and a copy of it as the worlds make ({ ...drivers, queue }), is ended once.
  await endBackgrounds([platform, { ...platform }, { background: two }, null], { between: async () => { order.push('between'); } });
  assert.deepEqual(order.slice(0, 2).sort(), ['stop one', 'stop two']);
  assert.equal(order[2], 'between');
  assert.deepEqual(order.slice(3).sort(), ['flush one', 'flush two']);
  assert.equal(order.length, 5);
  assert.deepEqual([one.live(), two.live()], [[], []]);
});

test('R15-BG-1: a failure does not stop the rest of the ending, and is not swallowed', async () => {
  const done = [];
  const bg = createBackground();
  bg.loop('broken', { stop: async () => { throw new Error('stop broke'); } });
  bg.loop('fine', { stop: async () => { done.push('fine stopped'); } });
  bg.batch('batch', { flush: async () => { done.push('flushed'); } });
  await assert.rejects(
    endBackgrounds([{ background: bg }], { between: async () => { throw new Error('between broke'); } }),
    (err) => err instanceof AggregateError && err.errors.length === 2,
  );
  assert.deepEqual(done, ['fine stopped', 'flushed']);
  assert.deepEqual(bg.live(), ['broken'], 'a loop whose stop failed is still live');
});

test('R15-BG-1: live() names a kicker until it is stopped and its turn in flight has ended', async () => {
  const bg = createBackground();
  let finish;
  const kicker = createKicker(() => new Promise((resolve) => { finish = resolve; }), { background: bg, name: 'slow', soon: 'now' });
  assert.deepEqual(bg.live(), ['slow'], 'a loop not stopped is live');
  kicker.kick();
  const stopping = bg.stop();
  await new Promise((resolve) => { setImmediate(resolve); });
  assert.equal(kicker.stopped, true);
  assert.deepEqual(bg.live(), ['slow'], 'stopped, but its turn is still in flight');
  finish();
  await stopping;
  assert.deepEqual(bg.live(), []);
});

test('R15-BG-1: startApp().close() stops the app\'s own loops, with a turn in flight', async () => {
  const app = await startApp();
  const background = app.ctx.platform?.background;
  assert.ok(background, 'the app has its platform.background');
  assert.ok(background.names().loops.includes('order-events'), `the app's loops are registered (${background.names().loops.join(', ')})`);
  app.ctx.orderEvents.kick();
  app.ctx.notify.kick();
  await app.close();
  assert.deepEqual(background.live(), [], 'no loop of the app is running once close() has resolved');
});

test('R15-BG-1: the p2 world\'s close stops the web server\'s and the worker\'s loops before its database closes, and nothing fails after', async () => {
  const world = await openP2World({ overrides: { notifyPollMs: POLL_MS } });
  const backgrounds = world.backgrounds();
  assert.ok(backgrounds.length >= 2, 'the web server and a worker');
  const worker = backgrounds[1];
  assert.ok(worker.live().includes('notify'), `the worker's notifications poll runs (${worker.live().join(', ')})`);

  const problems = await problemsDuring(async () => {
    await world.close();
    assert.deepEqual(backgrounds.map((b) => b.live()), backgrounds.map(() => []), 'no loop runs once the world has closed');
    // The poll ran every POLL_MS before close; several of its turns later, nothing has touched the closed database.
    await new Promise((resolve) => { setTimeout(resolve, POLL_MS * 5); });
  });
  assert.deepEqual(problems, [], 'nothing was logged or escaped after the world closed ("Cannot use a pool after calling end")');
});
