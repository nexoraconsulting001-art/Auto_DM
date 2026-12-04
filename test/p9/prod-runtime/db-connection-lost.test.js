// A Postgres connection that the server ends (a restart, a failover, pg_terminate_backend, a dropped database) must never
// take the process down: the work on it fails, is caught by the code that started it and is logged. R13-CRASH-1: a
// background transaction waiting for a pooled connection was handed one in the middle of the server's last message on it,
// before it had an error listener, and the server's "terminating connection" that followed became an uncaught exception.
//
// No Postgres is needed: a small server on 127.0.0.1 speaks just enough of the protocol (trust login, simple queries) and
// can end a connection the way Postgres does, a FATAL 57P01 sent right behind the answer to a query, in the same packet.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { openDb } from '../../../src/db/index.js';
import { createOrderEvents } from '../../../src/modules/orders/events.js';
import { log } from '../../../src/platform/log.js';

const message = (type, body = Buffer.alloc(0)) => {
  const head = Buffer.alloc(5);
  head.write(type, 0, 'latin1');
  head.writeInt32BE(body.length + 4, 1);
  return Buffer.concat([head, body]);
};
const int32 = (n) => {
  const b = Buffer.alloc(4);
  b.writeInt32BE(n);
  return b;
};
const cstr = (s) => Buffer.from(`${s}\0`, 'utf8');
const authOk = () => message('R', int32(0));
const ready = () => message('Z', Buffer.from('I'));
const complete = (tag) => message('C', cstr(tag));
const terminated = () => message('E', Buffer.concat([cstr('SFATAL'), cstr('VFATAL'), cstr('C57P01'), cstr('Mterminating connection due to administrator command'), Buffer.from([0])]));

/**
 * A fake Postgres. `onQuery(sql, socket)` answers one simple query: return the buffer to write, or null to say nothing.
 * Every query is answered CommandComplete + ReadyForQuery unless onQuery says otherwise.
 */
async function fakePostgres(onQuery) {
  const sockets = new Set();
  const queries = [];
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    let buf = Buffer.alloc(0);
    let started = false;
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        if (!started) {
          if (buf.length < 4) return;
          const len = buf.readInt32BE(0);
          if (buf.length < len) return;
          const code = buf.readInt32BE(4);
          buf = buf.subarray(len);
          if (code === 80877103) { // SSLRequest: no
            socket.write('N');
            continue;
          }
          started = true;
          socket.write(Buffer.concat([authOk(), ready()]));
          continue;
        }
        if (buf.length < 5) return;
        const type = String.fromCharCode(buf[0]);
        const len = buf.readInt32BE(1);
        if (buf.length < len + 1) return;
        const body = buf.subarray(5, len + 1);
        buf = buf.subarray(len + 1);
        if (type === 'X') return void socket.end();
        if (type !== 'Q') continue;
        const sql = body.toString('utf8').replace(/\0$/, '');
        queries.push(sql);
        const answer = onQuery(sql, socket);
        if (answer === undefined) socket.write(Buffer.concat([complete('SELECT 0'), ready()]));
        else if (answer) socket.write(answer);
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `postgres://bhava@127.0.0.1:${server.address().port}/bhava?sslmode=disable`,
    queries,
    close: () => new Promise((resolve) => {
      for (const s of sockets) s.destroy();
      server.close(() => resolve());
    }),
  };
}

/**
 * Answers `sql`, then at once ends that connection as Postgres does when its backend is terminated as it goes idle (DROP
 * DATABASE ... WITH (FORCE), pg_terminate_backend, a failover): the answer, the FATAL and the close in one packet.
 */
const endAfter = (target) => (sql, socket) => {
  if (sql !== target) return undefined;
  socket.end(Buffer.concat([complete('SELECT 1'), ready(), terminated()]));
  return null;
};

/** Collects the uncaught exceptions and unhandled rejections raised while fn runs, and the warnings logged meanwhile. */
async function watching(fn) {
  const escaped = [];
  const onEscape = (err) => escaped.push(err);
  process.on('uncaughtException', onEscape);
  process.on('unhandledRejection', onEscape);
  const warned = [];
  const original = log.warn;
  log.warn = (msg, fields) => {
    warned.push(msg);
    return original.call(log, msg, fields);
  };
  try {
    await fn();
    // The server's FATAL is handled on the next turns of the loop; give them a moment to run.
    await new Promise((resolve) => setTimeout(resolve, 100));
  } finally {
    log.warn = original;
    process.off('uncaughtException', onEscape);
    process.off('unhandledRejection', onEscape);
  }
  return { escaped, warned };
}

test('R13-CRASH-1: the server ending a connection right after a query, while a transaction waits for that connection, is logged and fails only that transaction', async () => {
  const pg = await fakePostgres(endAfter('SELECT 1'));
  const db = await openDb({ url: pg.url, migrate: false, poolSize: 1 });
  try {
    const { escaped, warned } = await watching(async () => {
      const first = db.query('SELECT 1');
      // The pool's one connection is busy, so this waits for it, and is handed it as the first query finishes.
      const waiting = db.tx(async (t) => t.query('SELECT 2'));
      await first;
      await assert.rejects(waiting, 'the transaction on the ended connection fails, and its caller hears it');
    });
    assert.deepEqual(escaped.map((e) => String(e?.message ?? e)), [], 'nothing escaped as an uncaught exception or rejection');
    assert.ok(warned.includes('db.connection_lost'), 'the lost connection is logged');
    // The pool goes on: a new connection serves the next statement, and the lost one is no longer counted.
    assert.deepEqual(await db.query('SELECT 3'), []);
    assert.deepEqual(db.connections(), { app: { total: 1, idle: 1, waiting: 0 } });
  } finally {
    await db.close();
    await pg.close();
  }
});

test('R13-CRASH-1: background work after a checkout (the order event bus) on a connection the server ends does not crash the process', async () => {
  const pg = await fakePostgres(endAfter('SELECT 1'));
  const db = await openDb({ url: pg.url, migrate: false, poolSize: 1 });
  try {
    const bus = createOrderEvents({ db });
    bus.on('order.created', 'test.listener', async () => {});
    const { escaped, warned } = await watching(async () => {
      const first = db.query('SELECT 1');
      // What place.js does once the order is committed: kick the bus and answer. Its drain waits for the busy connection.
      const kicked = bus.kick();
      await first;
      await kicked;
    });
    assert.deepEqual(escaped.map((e) => String(e?.message ?? e)), [], 'nothing escaped as an uncaught exception or rejection');
    assert.ok(warned.includes('db.connection_lost'), 'the lost connection is logged');
    assert.ok(warned.includes('order_events.kick_failed'), 'the bus reports its failed run and stays usable');
  } finally {
    await db.close();
    await pg.close();
  }
});
