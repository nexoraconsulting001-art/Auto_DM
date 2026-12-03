// R10-PROD-E1: on one Redis, every app's BullMQ queues, queue registry and dedupe keys were the same keys, so test apps (each with
// its own Postgres database) shared jobs and dropped each other's deduped jobs. config.queuePrefix keeps an app's keys apart;
// without it the keys are exactly the production ones. Redis is not available here: BullMQ and Redis are stand-ins over one
// shared key space, making the keys the way BullMQ does (`<prefix>:<queue>:...`, prefix 'bull' by default).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createQueue, queueKeys } from '../../../src/platform/queue.js';

const REDIS = { queueDriver: 'redis', redisUrl: 'redis://127.0.0.1:1' };

/** One Redis server: a key space, the Queue and Worker options seen, and the registry client every app's queue uses. */
function oneRedis() {
  const keys = new Map();
  const seen = { queues: [], workers: [] };
  const client = {
    async set(key, value, ...args) {
      if (args.includes('NX') && keys.has(key)) return null;
      keys.set(key, value);
      return 'OK';
    },
  };
  class Queue {
    constructor(name, opts) {
      this.name = name;
      this.prefix = opts?.prefix ?? 'bull'; // BullMQ's default
      seen.queues.push({ name, opts });
    }
    get client() { return Promise.resolve(client); }
    async add(_name, data, opts) {
      const id = opts.jobId ?? String(keys.size + 1);
      const key = `${this.prefix}:${this.name}:${id}`;
      if (!keys.has(key)) keys.set(key, data); // BullMQ keeps the first job of an id
      return { id };
    }
    async close() {}
  }
  class Worker {
    constructor(name, _processor, opts) { seen.workers.push({ name, opts }); }
    on() {}
    async close() {}
  }
  const registry = {
    async sadd(key, member) { const set = keys.get(key) ?? new Set(); set.add(member); keys.set(key, set); },
    async smembers(key) { return [...(keys.get(key) ?? [])]; },
  };
  const queue = (config = {}) => createQueue({ ...REDIS, ...config }, { bullmq: { Queue, Worker, UnrecoverableError: Error }, redis: registry });
  return { keys, seen, queue };
}

const settle = () => new Promise((r) => setTimeout(r, 10));

test('R10-PROD-E1: two apps with their own queuePrefix on one Redis keep their jobs, dedupe keys and queue lists apart', async () => {
  const redis = oneRedis();
  const a = redis.queue({ queuePrefix: 'bhava-test:ta' });
  const b = redis.queue({ queuePrefix: 'bhava-test:tb' });
  // The same business id and product in two apps' own databases: the same dedupe key, and both jobs must be kept.
  const job = ['catalog.recheck', { productId: 7 }, { tenantId: 2, dedupeKey: 'recheck:2:7:0' }];
  assert.ok(await a.enqueue(...job), 'app A queues its job');
  assert.ok(await b.enqueue(...job), 'app B queues the same job of its own business 2');
  assert.equal(await a.enqueue(...job), null, 'within one app the dedupe key still drops the second');
  await a.declare('system.backup');
  a.work('dm.send', async () => {});
  b.work('notify', async () => {});
  await settle();

  for (const key of redis.keys.keys()) assert.match(key, /^bhava-test:t[ab]:/, `every key is under an app's prefix: ${key}`);
  assert.ok(redis.keys.has('bhava-test:ta:bull:catalog.recheck:recheck_2_7_0'));
  assert.ok(redis.keys.has('bhava-test:tb:bull:catalog.recheck:recheck_2_7_0'));
  assert.ok(redis.keys.has('bhava-test:ta:bhava:dedupe:catalog.recheck:recheck_2_7_0'));
  assert.deepEqual(redis.seen.workers.map((w) => [w.name, w.opts.prefix]), [['dm.send', 'bhava-test:ta:bull'], ['notify', 'bhava-test:tb:bull']], 'a worker takes jobs from its own app only');
  assert.ok(redis.seen.queues.every((q) => /^bhava-test:t[ab]:bull$/.test(q.opts.prefix)));
  assert.deepEqual(await redis.keys.get('bhava-test:tb:bhava:queues'), new Set(['catalog.recheck', 'notify']), "app B's queue list holds its own queues only");
  await a.close();
  await b.close();
});

test('R10-PROD-E1: without a queuePrefix the keys are the production ones, and two apps on one Redis share them', async () => {
  const redis = oneRedis();
  const a = redis.queue();
  const b = redis.queue({ queuePrefix: '' });
  const job = ['catalog.recheck', { productId: 7 }, { tenantId: 2, dedupeKey: 'recheck:2:7:0' }];
  assert.ok(await a.enqueue(...job));
  assert.equal(await b.enqueue(...job), null, 'one key space: the second app\'s job is dropped (why each test app needs its own prefix)');
  a.work('dm.send', async () => {});
  await settle();
  assert.deepEqual([...redis.keys.keys()].sort(), ['bhava:dedupe:catalog.recheck:recheck_2_7_0', 'bhava:queues', 'bull:catalog.recheck:recheck_2_7_0']);
  assert.ok(redis.seen.queues.every((q) => !('prefix' in q.opts)), 'BullMQ is given no prefix: its own default');
  assert.ok(redis.seen.workers.every((w) => !('prefix' in w.opts)));
  await a.close();
  await b.close();
});

test('R10-PROD-E1: queueKeys names the keys under the prefix and refuses a prefix with spaces', () => {
  assert.deepEqual({ ...queueKeys(''), dedupe: queueKeys('').dedupe('q', 'id') }, { bullPrefix: null, registry: 'bhava:queues', dedupe: 'bhava:dedupe:q:id' });
  const k = queueKeys('bhava-test:t1');
  assert.deepEqual([k.bullPrefix, k.registry, k.dedupe('q', 'id')], ['bhava-test:t1:bull', 'bhava-test:t1:bhava:queues', 'bhava-test:t1:bhava:dedupe:q:id']);
  assert.throws(() => queueKeys('a b'), /spaces/);
});
