// R27-FEO2: nothing closed a test app's queue and cache (test/helpers.js startApp). On Redis each holds a connection, so a test
// file run without --test-force-exit (file-end-order's fixture, on the CI production profile) never ended: the fixture's test
// passed in 310 ms and its process ran into the parent's 120 s limit. The file's end now closes them, after every app's own
// close (R27-FEO3: closing them in close() itself broke files that close an app without awaiting it). Here the app runs on a
// stand-in Redis that answers the few commands the drivers send, on every profile: once the file's end has run, no connection
// to it may be left open. node:test runs a file's after() hooks in the order they were registered, and helpers.js registers
// the file's end as it loads, so this file's own after() below runs after it.
import assert from 'node:assert/strict';
import net from 'node:net';
import { after, test } from 'node:test';
import { startApp } from '../../helpers.js';

/** A Redis stand-in: RESP commands in, the minimal answers ioredis needs out. Records the commands and keeps the open sockets. */
async function standInRedis() {
  const open = new Set();
  const commands = [];
  const waiters = [];
  const server = net.createServer((sock) => {
    open.add(sock);
    sock.on('close', () => open.delete(sock));
    sock.on('error', () => {});
    let buf = '';
    sock.on('data', (chunk) => {
      buf += chunk.toString('latin1');
      for (;;) {
        const lines = buf.split('\r\n');
        const n = Number(lines[0].slice(1));
        if (buf[0] !== '*' || lines.length < 2 + 2 * n) return;
        const args = Array.from({ length: n }, (_, i) => lines[2 + 2 * i]);
        buf = lines.slice(1 + 2 * n).join('\r\n');
        const cmd = args[0].toUpperCase();
        commands.push(cmd);
        if (cmd === 'INFO') {
          const info = '# Server\r\nredis_version:7.2.0\r\nloading:0\r\n';
          sock.write(`$${info.length}\r\n${info}\r\n`);
        } else if (cmd === 'SADD') sock.write(':1\r\n');
        else if (cmd === 'GET') sock.write('$-1\r\n');
        else if (cmd === 'SCAN') sock.write('*2\r\n$1\r\n0\r\n*0\r\n');
        else if (cmd === 'QUIT') { sock.write('+OK\r\n'); sock.end(); }
        else sock.write('+OK\r\n');
        for (const w of waiters.splice(0)) w();
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `redis://127.0.0.1:${server.address().port}`,
    open,
    commands,
    /** Resolves once `cmd` has been received. */
    async received(cmd) {
      while (!commands.includes(cmd)) await new Promise((resolve) => waiters.push(resolve));
    },
    close() {
      for (const sock of open) sock.destroy();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}

let redis;

test('a test app on the Redis queue and cache is connected while it runs', async () => {
  redis = await standInRedis();
  const app = await startApp({ overrides: { queueDriver: 'redis', cacheDriver: 'redis', redisUrl: redis.url } });
  // The app declares its queues as it starts (a registry connection); the cache connects on its first use.
  await redis.received('SADD');
  await app.ctx.platform.cache.get('probe');
  await redis.received('GET');
  assert.ok(redis.open.size >= 2, `the queue and the cache are connected (${redis.open.size} open)`);

  await app.close();
});

after(async () => {
  if (!redis) return; // the test failed before it started one
  // Each socket's end reaches the stand-in a moment after the client's close resolves; a socket still open then never ends.
  const ended = Promise.all([...redis.open].map((sock) => new Promise((resolve) => (sock.destroyed ? resolve() : sock.once('close', resolve)))));
  let timer;
  const still = new Promise((resolve) => { timer = setTimeout(() => resolve('open'), 5000); });
  const outcome = await Promise.race([ended.then(() => 'closed'), still]);
  clearTimeout(timer);
  const open = redis.open.size;
  await redis.close();
  assert.equal(outcome, 'closed', `${open} connection(s) to Redis still open after the file's end; commands: ${redis.commands.join(' ')}`);
});
