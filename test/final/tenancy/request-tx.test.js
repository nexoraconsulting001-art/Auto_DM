// R11-FIX-E1: db.requestTx(fn) holds every statement fn makes on the handle, through any repo, in one transaction. A service
// operator's write and a seller's approval of a draft run in it, so the service check, the writes and the record commit
// together (test/p7/spec-p7/services.test.js F-92).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { APP_ROLE } from '../../../src/db/index.js';
import { withTenant } from '../../../src/tenancy.js';
import { setup } from '../../helpers.js';

const WHO = `SELECT current_user::text AS role, current_setting('app.tenant_id', true) AS tenant`;
const mark = (db, tenant, action) => db.query(`INSERT INTO audit_log (tenant_id, actor, action) VALUES ($1, 'test', $2)`, [tenant.id, action]);
const marks = async (db, tenant) => (await db.platform.query(`SELECT action FROM audit_log WHERE tenant_id = $1 AND actor = 'test' ORDER BY id`, [tenant.id])).map((r) => r.action);

async function withDb(run) {
  const { db, tenant } = await setup();
  try {
    await run(db, tenant);
  } finally {
    await db.close();
  }
}

test('what fn writes commits together when it returns, and none of it when it throws', async () => {
  await withDb(async (db, tenant) => {
    await withTenant(tenant, () => db.requestTx(async () => {
      await mark(db, tenant, 'one');
      await db.tx((t) => t.query(`INSERT INTO audit_log (tenant_id, actor, action) VALUES ($1, 'test', 'two')`, [tenant.id]));
    }));
    await assert.rejects(() => withTenant(tenant, () => db.requestTx(async () => {
      await mark(db, tenant, 'three');
      throw new Error('refused');
    })), /refused/);
    assert.deepEqual(await marks(db, tenant), ['one', 'two']);
  });
});

test('a failing statement that its code catches undoes only itself; a db.tx that throws undoes only its own part', async () => {
  await withDb(async (db, tenant) => {
    await withTenant(tenant, () => db.requestTx(async () => {
      await mark(db, tenant, 'before');
      await assert.rejects(() => db.query('SELECT 1 / 0'), /division by zero/);
      await assert.rejects(() => db.tx(async (t) => {
        await t.query(`INSERT INTO audit_log (tenant_id, actor, action) VALUES ($1, 'test', 'inner')`, [tenant.id]);
        throw new Error('inner refused');
      }), /inner refused/);
      await mark(db, tenant, 'after');
    }));
    assert.deepEqual(await marks(db, tenant), ['before', 'after']);
  });
});

test('statements made at once take turns on the one transaction, and every one is in it', async () => {
  await withDb(async (db, tenant) => {
    await withTenant(tenant, () => db.requestTx(() => Promise.all(['a', 'b', 'c', 'd', 'e'].map((action) => mark(db, tenant, action)))));
    assert.deepEqual((await marks(db, tenant)).sort(), ['a', 'b', 'c', 'd', 'e']);
  });
});

test('the business statements in it are fenced to the business; with one login db.platform in it is the owner for its statement only', async () => {
  await withDb(async (db, tenant) => {
    await withTenant(tenant, () => db.requestTx(async () => {
      assert.deepEqual(await db.query(WHO), [{ role: APP_ROLE, tenant: String(tenant.id) }]);
      const [platform] = await db.platform.query(WHO);
      assert.notEqual(platform.role, APP_ROLE);
      if (db.logins === 1) assert.equal(platform.tenant, '');
      assert.deepEqual(await db.query(WHO), [{ role: APP_ROLE, tenant: String(tenant.id) }], 'the fence is back after it');
      assert.deepEqual(await db.tx((t) => t.query(WHO)), [{ role: APP_ROLE, tenant: String(tenant.id) }]);
    }));
  });
});

test('afterCommit runs its hook once the transaction has committed, and never when it rolled back', async () => {
  await withDb(async (db, tenant) => {
    const ran = [];
    await withTenant(tenant, () => db.requestTx(async () => {
      db.afterCommit(() => ran.push('committed'));
      assert.deepEqual(ran, [], 'not before the commit');
    }));
    await assert.rejects(() => withTenant(tenant, () => db.requestTx(async () => {
      db.afterCommit(() => ran.push('rolled back'));
      throw new Error('refused');
    })), /refused/);
    db.afterCommit(() => ran.push('outside'));
    assert.deepEqual(ran, ['committed', 'outside']);
  });
});

test('a request transaction is for one business', async () => {
  await withDb(async (db, tenant) => {
    await assert.rejects(() => db.requestTx(async () => {}), /needs a business/);
    await assert.rejects(() => withTenant(tenant, () => db.requestTx(() => withTenant(tenant.id + 1000, () => db.query('SELECT 1')))), /business it was started in/);
  });
});
