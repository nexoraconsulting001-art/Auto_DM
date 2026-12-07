// R27-Q05: a beacon (POST /_t/e) is the buyer request with the tightest p95 (100 ms, Q-05). On
// Postgres every statement made on its own is a transaction of its own (BEGIN with the business fence, the statement, COMMIT:
// three round trips), so a statement outside the hit's transaction costs three times one inside it. The business's time zone
// was read on its own before the hit's transaction, and the tag settings were read twice when no tag is on: 4 statements on
// their own and a transaction of 3, 17 round trips on two logins. Here one beacon of the load mix's shape is counted.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { test } from 'node:test';
import { startApp } from '../../helpers.js';

test('a beacon reads its business\'s settings once each and its time zone inside its own transaction', async (t) => {
  const app = await startApp();
  t.after(() => app.close());
  const db = app.ctx.db;
  const alone = [];
  const inTx = [];
  let txs = 0;
  const flat = (sql) => sql.replace(/\s+/g, ' ').trim();
  const query = db.query.bind(db);
  const tx = db.tx.bind(db);
  db.query = (sql, params) => { alone.push(flat(sql)); return query(sql, params); };
  db.tx = (fn) => {
    txs += 1;
    return tx((runner) => fn({ ...runner, query: (sql, params) => { inTx.push(flat(sql)); return runner.query(sql, params); } }));
  };
  const beacon = () => fetch(`${app.base}/_t/e`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', host: 'default.bhava.test' },
    body: JSON.stringify({ name: 'page_view', path: '/shop', pageKind: 'store', eventId: crypto.randomBytes(8).toString('hex') }),
  });
  assert.equal((await beacon()).status, 204);
  alone.length = 0;
  inTx.length = 0;
  txs = 0;

  assert.equal((await beacon()).status, 204);
  assert.equal(txs, 1, 'one transaction for the hit');
  assert.ok(inTx.some((sql) => /^SELECT timezone FROM tenants/.test(sql)), `the time zone is read in the hit's transaction: ${JSON.stringify(inTx)}`);
  assert.ok(inTx.some((sql) => /^INSERT INTO traffic_events/.test(sql)), 'the event is written in it');
  assert.deepEqual([...new Set(alone)], alone, `no statement is made twice on its own: ${JSON.stringify(alone)}`);
  assert.equal(alone.filter((sql) => /FROM tag_settings/.test(sql)).length, 1, 'the tag settings are read once');
  assert.equal(alone.filter((sql) => /FROM tenants/.test(sql)).length, 0, 'the time zone is not read on its own');
  assert.ok(alone.length <= 2, `at most the session's rollup and the tag settings on their own: ${JSON.stringify(alone)}`);

  // The hit was still recorded.
  const [event] = await db.platform.query('SELECT name, page_kind FROM traffic_events ORDER BY id DESC LIMIT 1');
  assert.deepEqual(event, { name: 'page_view', page_kind: 'store' });
});
