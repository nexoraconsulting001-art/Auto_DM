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
      const [platformTx] = await db.platform.tx((t) => t.query(WHO));
      assert.notEqual(platformTx.role, APP_ROLE, 'a db.platform.tx in it runs as the app role');
      if (db.logins === 1) assert.equal(platformTx.tenant, '');
      assert.deepEqual(await db.query(WHO), [{ role: APP_ROLE, tenant: String(tenant.id) }], 'the fence is back after the platform tx');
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
    await assert.rejects(() => withTenant(tenant, () => db.requestTx(() => withTenant(tenant.id + 1000, () => db.tx((t) => t.query('SELECT 1'))))), /business it was started in/);
  });
});

test('exec is fenced to the business like query, in and out of a request transaction; db.platform.exec and a query with no parameters work', async () => {
  await withDb(async (db, tenant) => {
    const [other] = await db.platform.query(`INSERT INTO tenants (slug, name) VALUES ('exec-other', 'Exec Other') RETURNING id`);
    const insert = (tenantId, action) => `INSERT INTO audit_log (tenant_id, actor, action) VALUES (${Number(tenantId)}, 'test', '${action}')`;
    await withTenant(tenant, () => db.exec(insert(tenant.id, 'exec')));
    await withTenant(tenant, () => db.requestTx(() => db.exec(insert(tenant.id, 'exec in a request'))));
    await assert.rejects(() => withTenant(tenant, () => db.exec(insert(other.id, 'exec for another business'))), /row-level security/);
    await db.platform.exec(insert(tenant.id, 'platform exec'));
    assert.deepEqual(await marks(db, tenant), ['exec', 'exec in a request', 'platform exec']);
    assert.deepEqual(await withTenant(tenant, () => db.query(`SELECT current_setting('app.tenant_id', true) AS tenant`)), [{ tenant: String(tenant.id) }]);
  });
});

test('a db.tx in a request transaction holds what is made under it, its hooks wait for the commit, and a request transaction inside one joins it', { timeout: 60_000 }, async () => {
  await withDb(async (db, tenant) => {
    const ran = [];
    await withTenant(tenant, () => db.requestTx(async () => {
      await assert.rejects(() => db.tx(async () => {
        await mark(db, tenant, 'made under a db.tx that failed');
        db.afterCommit(() => ran.push('hook of the failed db.tx'));
        throw new Error('nested refused');
      }), /nested refused/);
      await db.tx(async (t) => {
        await t.exec(`INSERT INTO audit_log (tenant_id, actor, action) VALUES (${Number(tenant.id)}, 'test', 'nested exec')`);
        db.afterCommit(() => ran.push('hook of the db.tx'));
      });
      assert.deepEqual(ran, [], 'not before the commit');
      await db.requestTx(() => mark(db, tenant, 'joined'));
    }));
    assert.deepEqual(ran, ['hook of the db.tx']);
    assert.deepEqual(await marks(db, tenant), ['nested exec', 'joined']);

    // When the outer one fails, nothing of the one inside it stays.
    await assert.rejects(() => withTenant(tenant, () => db.requestTx(async () => {
      await db.requestTx(() => mark(db, tenant, 'inside a failed one'));
      throw new Error('outer refused');
    })), /outer refused/);
    assert.deepEqual(await marks(db, tenant), ['nested exec', 'joined']);
  });
});

test('work still running when fn returns runs outside the transaction and answers; work outliving a db.tx that fails undoes only itself', { timeout: 60_000 }, async () => {
  await withDb(async (db, tenant) => {
    let queued;
    let later;
    let resume;
    const gate = new Promise((resolve) => { resume = resolve; });
    await withTenant(tenant, () => db.requestTx(async () => {
      db.query('SELECT 1'); // still running when fn returns
      // Asks once the commit is already waiting behind that statement: it is answered outside the transaction.
      queued = (async () => {
        await new Promise((resolve) => setImmediate(resolve));
        return db.query('SELECT 2 AS n');
      })();
      // Asks after the commit.
      later = (async () => {
        await gate;
        return db.query(WHO);
      })();
    }));
    assert.deepEqual(await queued, [{ n: 2 }]);
    resume();
    assert.deepEqual(await later, [{ role: APP_ROLE, tenant: String(tenant.id) }]);

    await withTenant(tenant, () => db.requestTx(async () => {
      let go;
      const wait = new Promise((resolve) => { go = resolve; });
      let late;
      await db.tx(async () => {
        late = (async () => {
          await wait;
          return Promise.all([db.query('SELECT 1 / 0').catch((err) => err.message), db.query('SELECT 3 AS n')]);
        })();
      });
      go();
      // Once the db.tx has ended, its leftover work takes turns with the request's own statements, never alongside them.
      const [leftover] = await Promise.all([late, mark(db, tenant, 'beside late work 1'), mark(db, tenant, 'beside late work 2')]);
      assert.deepEqual(leftover, ['division by zero', [{ n: 3 }]]);
      await mark(db, tenant, 'after a late failure');
    }));
    assert.deepEqual((await marks(db, tenant)).sort(), ['after a late failure', 'beside late work 1', 'beside late work 2']);
  });
});
