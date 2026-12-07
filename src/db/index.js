import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { log } from '../platform/log.js';
import { currentTenant } from '../tenancy.js';
import { migrationFiles } from './migration-files.js';

export const MIGRATIONS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'migrations');

// Any constant works; every process that migrates takes this lock, so two servers starting at once
// never apply the same migration twice.
const MIGRATION_LOCK = 4_242_001;

/** The role business work runs as: not the owner of anything, no superuser, and unable to bypass row-level security. */
export const APP_ROLE = 'bhava_app';

// A role belongs to the whole server, so another database there may have made it first, even at this moment.
// A login that is not a superuser has to be a member of the role to step down into it.
const ENSURE_APP_ROLE = `DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${APP_ROLE}') THEN
    BEGIN
      CREATE ROLE ${APP_ROLE} NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
    EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL;
    END;
  END IF;
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    EXECUTE format('GRANT ${APP_ROLE} TO %I', current_user);
  END IF;
END $$`;

/** Makes the app role on this server. Migrations do it, and so does a restore, which may be onto a new server. */
export const ensureAppRole = (db) => db.exec(ENSURE_APP_ROLE);

/**
 * Opens the database and applies any migrations not yet applied.
 * - `url` set: Postgres via `pg`. This is what QA and production use.
 * - `url` and `ownerUrl` set: two logins. `url` logs in as the restricted app role and does all business work;
 *   `ownerUrl` logs in as the owner of the tables and is used for migrations and `platform` only.
 * - `url` empty: embedded Postgres (PGlite) in `dataDir`, or in memory when `dataDir` is omitted.
 *   Only for tests and quick local runs: PGlite can be open in one process at a time, so it cannot
 *   serve a web server and a worker together.
 * Returns { query(sql, params) -> rows, exec(sql), tx(fn), snapshot(fn), requestTx(fn), afterCommit(hook), close(), kind, logins, platform }.
 * Inside tx, fn receives { query, exec }. requestTx: see requestTransactions() below.
 *
 * Inside withTenant() every query and transaction runs as APP_ROLE with app.tenant_id set for that transaction, so
 * row-level security holds it to the current business. `platform` is the same three calls without that fence, for
 * the few things that are about no single business or look across them: routing, the job queue, the Platform Console.
 *
 * With one login (`logins` is 1) the connection is the owner's and steps down to APP_ROLE for each business
 * transaction. With two (`logins` is 2) business work is on a connection that was never the owner, so nothing
 * it runs can step back up; and its work outside withTenant() sees no business rows at all.
 *
 * `idleMs` is how long a Postgres connection nobody is using stays open before it goes back to the server (pg's own
 * 10 seconds by default, right for a long-lived process). A handle that is used for a moment and then left, as a test's
 * database is, sets it short, so its connections don't hold server slots after its work is done.
 */
export async function openDb({ url = '', ownerUrl = '', dataDir, migrate = true, poolSize = 10, idleMs } = {}) {
  if (ownerUrl && !url) throw new Error('DATABASE_OWNER_URL is set without DATABASE_URL: set DATABASE_URL to the app login.');
  if (ownerUrl && ownerUrl !== url) return openTwoLogins({ url, ownerUrl, migrate, poolSize, idleMs });
  const driver = url ? await openPg(url, poolSize, idleMs) : await openPglite(dataDir);
  const db = fenced(driver, driver);
  if (migrate) await runMigrations(db);
  return db;
}

/** The connection migrations, backups and restores use: the owner's when there are two logins. */
export const ownerDatabaseUrl = (config) => config.databaseOwnerUrl || config.databaseUrl;

/**
 * Opens the database for a running process (web, worker, server commands). Postgres is the only runtime
 * database: without DATABASE_URL this refuses, unless NODE_ENV=test or ALLOW_PGLITE=1.
 * In production, one login for everything still works and is warned about once, here at start.
 */
export async function openRuntimeDb(config, env = process.env) {
  if (!config.databaseUrl && !config.databaseOwnerUrl && env.NODE_ENV !== 'test' && env.ALLOW_PGLITE !== '1') {
    throw new Error('DATABASE_URL is required: Postgres is the only runtime database. For a quick local run on the built-in database, set ALLOW_PGLITE=1.');
  }
  const db = await openDb({ url: config.databaseUrl, ownerUrl: config.databaseOwnerUrl, dataDir: config.dataDir });
  if (db.logins === 1 && db.kind === 'postgres' && env.NODE_ENV === 'production') {
    log.warn('db.single_login', { hint: 'DATABASE_URL logs in as the owner. Set DATABASE_OWNER_URL and point DATABASE_URL at the app login (HANDOFF.md).' });
  }
  return db;
}

// The owner pool only serves routing, the job queue and the Platform Console, so it is the smaller one.
const ownerPoolSize = (poolSize) => Math.max(2, Math.ceil(poolSize / 2));

async function openTwoLogins({ url, ownerUrl, migrate, poolSize, idleMs }) {
  const owner = await openPg(ownerUrl, ownerPoolSize(poolSize), idleMs);
  try {
    if (migrate) await runMigrations(owner);
    return fenced(await openAppLogin(owner, url, poolSize, idleMs), owner);
  } catch (err) {
    await owner.close();
    throw err;
  }
}

// invalid_password and invalid_authorization_specification: the login is not there yet, or has another password.
const CANNOT_LOG_IN = new Set(['28P01', '28000']);

/** Connects as the app login. The first time on a server (or after a restore onto a new one) the owner makes the login. */
async function openAppLogin(owner, url, poolSize, idleMs) {
  for (let attempt = 0; ; attempt++) {
    const app = await openPg(url, poolSize, idleMs);
    try {
      await assertRestrictedLogin(app);
      return app;
    } catch (err) {
      await app.close();
      if (!CANNOT_LOG_IN.has(err.code) || attempt === 3) throw err;
    }
    // Web and worker may both be here at once, and only one of them at a time can change a role.
    await ensureAppLogin(owner, url).catch(() => new Promise((r) => setTimeout(r, 100 + Math.random() * 400)));
  }
}

/**
 * Lets the user and password in `appUrl` log in as the app role. Run on the owner connection. The user is APP_ROLE
 * itself, or another name (one per environment when several share a server), which is then made a member of it.
 */
export async function ensureAppLogin(db, appUrl) {
  const u = new URL(appUrl);
  const name = decodeURIComponent(u.username);
  const password = decodeURIComponent(u.password);
  if (!name || !password) throw new Error('The app connection needs a user and a password.');
  await db.exec(ENSURE_APP_ROLE);
  const [{ exists, change, member }] = await db.query(
    `SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = $1) AS exists,
            format('ROLE %I LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION PASSWORD %L', $1::text, $2::text) AS change,
            format('GRANT ${APP_ROLE} TO %I', $1::text) AS member`,
    [name, password],
  );
  await db.exec(`${exists ? 'ALTER' : 'CREATE'} ${change}`);
  if (name !== APP_ROLE) await db.exec(member);
}

/**
 * Refuses a login that could get around the fence: one that is a superuser, can bypass row-level security, can make
 * roles or databases, owns anything, or belongs to any role but APP_ROLE. Returns the login's name.
 */
export async function assertRestrictedLogin(db) {
  const [r] = await db.query(
    `SELECT r.rolname AS name, r.rolsuper, r.rolbypassrls, r.rolcreaterole, r.rolcreatedb, r.rolreplication,
            pg_has_role(r.oid, '${APP_ROLE}', 'USAGE') AS is_app,
            EXISTS (SELECT 1 FROM pg_class c WHERE c.relowner IN (r.oid, a.oid))
              OR EXISTS (SELECT 1 FROM pg_namespace n WHERE n.nspowner IN (r.oid, a.oid))
              OR EXISTS (SELECT 1 FROM pg_proc p WHERE p.proowner IN (r.oid, a.oid))
              OR EXISTS (SELECT 1 FROM pg_database d WHERE d.datdba IN (r.oid, a.oid)) AS owns,
            EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.member IN (r.oid, a.oid) AND m.roleid <> a.oid) AS other_roles
       FROM pg_roles r JOIN pg_roles a ON a.rolname = '${APP_ROLE}'
      WHERE r.rolname = current_user`,
  );
  if (!r) throw new Error(`The role ${APP_ROLE} does not exist yet: run the migrations on the owner connection first.`);
  const wrong = [
    r.rolsuper && 'is a superuser',
    r.rolbypassrls && 'can bypass row-level security',
    r.rolcreaterole && 'can create roles',
    r.rolcreatedb && 'can create databases',
    r.rolreplication && 'can replicate',
    !r.is_app && `is not ${APP_ROLE} or a member of it`,
    r.owns && 'owns tables, functions, a schema or a database',
    r.other_roles && `belongs to a role other than ${APP_ROLE}`,
  ].filter(Boolean);
  if (wrong.length) throw new Error(`DATABASE_URL must log in as the restricted app role, but its login ${wrong.join(', ')}. Put the owner's connection in DATABASE_OWNER_URL.`);
  return r.name;
}

/** Applies migrations/NNN_name.sql in order, each in its own transaction. Returns the versions applied. */
export async function runMigrations(handle, dir = MIGRATIONS_DIR) {
  const db = handle.platform ?? handle;
  await db.tx(async (t) => {
    await t.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_LOCK]);
    await t.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
      version    text PRIMARY KEY,
      applied_at timestamptz NOT NULL DEFAULT now()
    )`);
    await t.exec(ENSURE_APP_ROLE);
  });
  const applied = [];
  for (const { file, version } of migrationFiles(dir)) {
    const sql = fs.readFileSync(path.join(dir, file), 'utf8');
    const ran = await db.tx(async (t) => {
      await t.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_LOCK]);
      const [done] = await t.query('SELECT 1 FROM schema_migrations WHERE version = $1', [version]);
      if (done) return false;
      await t.exec(sql);
      await t.query('INSERT INTO schema_migrations (version) VALUES ($1)', [version]);
      return true;
    });
    if (ran) applied.push(file);
  }
  return applied;
}

/**
 * Puts the fence around `app` and leaves `owner` as `platform`. One login: `app` is the owner's own connection and
 * steps down to APP_ROLE inside withTenant(). Two logins: `app` already is the restricted role, and every piece of
 * its work names the business (or none) for that transaction, so nothing a pooled connection was left with counts.
 */
function fenced(app, owner) {
  const twoLogins = app !== owner;
  // withTenant() only accepts a positive integer, so the id is safe to write into the statement.
  const fence = () => {
    const tenant = currentTenant();
    if (twoLogins) return `SELECT set_config('app.tenant_id', '${tenant ? Number(tenant.id) : ''}', true)`;
    return tenant ? `SET LOCAL ROLE ${APP_ROLE}; SELECT set_config('app.tenant_id', '${Number(tenant.id)}', true)` : '';
  };
  const request = requestTransactions({ app, fence, platformInside: !twoLogins });
  return {
    kind: app.kind,
    logins: twoLogins ? 2 : 1,
    close: async () => {
      await app.close();
      if (twoLogins) await owner.close();
    },
    requestTx: request.run,
    afterCommit: request.afterCommit,
    /** Postgres only: each pool's connections, { total, idle, waiting } (waiting: statements queued for one). Null on PGlite. */
    connections: () => (app.connections ? { app: app.connections(), ...(twoLogins ? { owner: owner.connections() } : {}) } : null),
    platform: {
      query: (sql, params = []) => request.platform((t) => t.query(sql, params), () => owner.query(sql, params)),
      exec: (sql) => request.platform((t) => t.exec(sql), () => owner.exec(sql)),
      tx: (fn) => request.platformTx(fn, () => owner.tx(fn)),
      afterCommit: request.afterCommit,
    },
    query(sql, params = []) {
      return request.business((t) => t.query(sql, params), () => {
        const start = fence();
        return start ? app.tx((t) => t.query(sql, params), start) : app.query(sql, params);
      });
    },
    exec(sql) {
      return request.business((t) => t.exec(sql), () => {
        const start = fence();
        return start ? app.tx((t) => t.exec(sql), start) : app.exec(sql);
      });
    },
    tx: (fn) => request.businessTx(fn, () => app.tx(fn, fence())),
    /**
     * Like tx, for a read made of several statements that must agree: every statement of fn sees the database as it was at
     * the first one (REPEATABLE READ), not as it is when each runs. Separate statements, each its own snapshot, could show a
     * product's row from before a write and its last check from after it (R26-K25). Inside a request transaction it is a
     * savepoint of that transaction, which keeps that transaction's own isolation.
     */
    snapshot: (fn) => request.businessTx(fn, () => app.tx(fn, [SNAPSHOT_START, fence()].filter(Boolean).join('; '))),
  };
}

/** The first statement of a snapshot transaction: allowed only before any query, so it comes before the fence. */
const SNAPSHOT_START = 'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ';

/** Runs the calls given to it one at a time, in the order they were made. */
function oneAtATime() {
  let tail = Promise.resolve();
  return (fn) => {
    const run = tail.then(fn);
    tail = run.catch(() => {});
    return run;
  };
}

const SKIPPED = Symbol('skipped');

/**
 * A request-scoped transaction (R11-FIX-E1): requestTx(fn) runs fn with every statement made on this database handle,
 * however deep in a module and whichever repo makes it, inside ONE transaction that commits when fn returns and rolls back
 * when it throws. The API router uses it for a service operator's write, and the team feed for approving a draft, so the
 * entitlement check, the route's writes and the change record commit together or not at all (api-v1/operator.js).
 *
 *   - Each statement made through the handle runs in a savepoint of its own: one that fails and is caught by the code that
 *     made it (a unique violation answered as a conflict, a best-effort write) undoes only itself, as it did when it was a
 *     transaction of its own, and the request's transaction goes on.
 *   - db.tx() inside it is a savepoint; the statements of its fn, and those made under it, run on that savepoint.
 *   - Statements made at once (Promise.all) take turns on the one transaction.
 *   - With one login, db.platform inside it runs in the same transaction, stepped up from the app role for that statement
 *     only: the built-in database has one connection, so a statement outside the transaction would wait for it forever.
 *     With two logins the app connection can never step up, so db.platform stays on the owner's pool, outside it.
 *   - afterCommit(hook) inside it runs hook once the transaction has committed, never when it (or the savepoint the hook
 *     was registered in) rolled back; outside one, at once.
 *   - Work still running after fn returned (started and not awaited) runs outside it, as it always did.
 * Every business statement in it is for the business it was started in.
 */
function requestTransactions({ app, fence, platformInside }) {
  const store = new AsyncLocalStorage();
  const unfence = `SET LOCAL ROLE NONE; SELECT set_config('app.tenant_id', '', true)`;

  /** The innermost level of a request transaction still open in this async context, or null. */
  function open() {
    let level = store.getStore() ?? null;
    while (level && level.done) level = level.parent;
    return level;
  }

  function checkTenant(level) {
    if (Number(currentTenant()?.id) !== level.root.tenantId) throw new Error('A request transaction is for the business it was started in.');
  }

  /** Runs work(level) in the innermost open level, when its turn comes, or plain() when there is none. */
  async function routed(work, plain) {
    for (;;) {
      const level = open();
      if (!level) return plain();
      const out = await level.turn(() => (level.done ? SKIPPED : work(level)));
      if (out !== SKIPPED) return out;
    }
  }

  const switchTo = (level, mode) => (mode === 'platform' ? unfence : level.root.fence);

  /** Opens a savepoint as `mode` (the business, or the platform stepped up from it), runs body, and releases it or rolls it back. */
  async function savepoint(level, mode, body) {
    const t = level.root.t;
    const name = `bhava_request_${level.root.next++}`;
    await t.exec(`SAVEPOINT ${name}`);
    try {
      if (mode !== level.mode) await t.exec(switchTo(level, mode));
      const result = await body(t);
      if (mode !== level.mode) await t.exec(switchTo(level, level.mode));
      await t.exec(`RELEASE SAVEPOINT ${name}`);
      return result;
    } catch (err) {
      // Rolling back to the savepoint also puts back the role and the business the level runs as.
      await t.exec(`ROLLBACK TO SAVEPOINT ${name}; RELEASE SAVEPOINT ${name}`);
      throw err;
    }
  }

  /** A transaction inside the request's: a savepoint holding fn's statements and those made under it. */
  function nested(level, mode, fn) {
    const child = { root: level.root, parent: level, mode, turn: oneAtATime(), done: false, hooks: [] };
    const close = () => child.turn(() => { child.done = true; });
    return savepoint(level, mode, async (t) => {
      const handle = { query: (sql, params = []) => child.turn(() => t.query(sql, params)), exec: (sql) => child.turn(() => t.exec(sql)) };
      let result;
      try {
        result = await store.run(child, () => fn(handle));
      } finally {
        await close();
      }
      level.hooks.push(...child.hooks);
      return result;
    });
  }

  async function run(fn) {
    if (open()) return fn();
    const tenant = currentTenant();
    if (!tenant) throw new Error('A request transaction needs a business.');
    const start = fence();
    const root = { t: null, fence: start, tenantId: Number(tenant.id), next: 0, mode: 'business', parent: null, turn: oneAtATime(), done: false, hooks: [] };
    root.root = root;
    const result = await app.tx(async (t) => {
      root.t = t;
      try {
        return await store.run(root, fn);
      } finally {
        // What is already waiting its turn runs in the transaction; anything later runs outside it.
        await root.turn(() => { root.done = true; });
      }
    }, start);
    for (const hook of root.hooks) {
      try {
        await hook();
      } catch (err) {
        log.warn('db.after_commit_failed', { code: err?.code ?? 'error' });
      }
    }
    return result;
  }

  return {
    run,
    business: (work, plain) => routed((level) => {
      checkTenant(level);
      return savepoint(level, 'business', work);
    }, plain),
    businessTx: (fn, plain) => routed((level) => {
      checkTenant(level);
      return nested(level, 'business', fn);
    }, plain),
    platform: (work, plain) => (platformInside ? routed((level) => savepoint(level, 'platform', work), plain) : plain()),
    platformTx: (fn, plain) => (platformInside ? routed((level) => nested(level, 'platform', fn), plain) : plain()),
    afterCommit(hook) {
      const level = open();
      if (!level) return hook();
      level.hooks.push(hook);
      return undefined;
    },
  };
}

/**
 * bigint (int8) as PGlite gives it: a number when it fits exactly, a BigInt when it doesn't. pg's own default is a string, so
 * money in bigint paise (Phase 3) and every count(*) would be a number on one driver and text on the other.
 */
export const parseInt8 = (text) => {
  const n = Number(text);
  return Number.isSafeInteger(n) ? n : BigInt(text);
};

function pgTypes(pg) {
  const INT8 = 20;
  const INT8_ARRAY = 1016;
  const int8Array = pg.types.getTypeParser(INT8_ARRAY, 'text');
  return {
    getTypeParser(oid, format) {
      if (format !== 'binary' && oid === INT8) return parseInt8;
      if (format !== 'binary' && oid === INT8_ARRAY) return (text) => int8Array(text)?.map((v) => (v === null ? null : parseInt8(v)));
      return pg.types.getTypeParser(oid, format);
    },
  };
}

async function openPg(url, poolSize, idleMs) {
  const { default: pg } = await import('pg');
  const ssl = /sslmode=disable|localhost|127\.0\.0\.1|@postgres[:/]/.test(url) ? false : { rejectUnauthorized: false };
  const idle = idleMs > 0 ? { idleTimeoutMillis: idleMs } : {};
  const pool = new pg.Pool({ connectionString: url, ssl, max: poolSize, allowExitOnIdle: true, types: pgTypes(pg), ...idle });
  // Postgres restarting or ending a connection (a failover, pg_terminate_backend, DROP DATABASE ... WITH (FORCE)) is an error
  // event on its client, which ends the process when the client has no listener. pg-pool listens only while a client is idle and
  // takes its listener off as it hands the client out, so every client gets one of its own, for its whole life, as it is made
  // (R13-CRASH-1): a transaction waiting for a connection was handed one in the middle of the server's last packet on it, before
  // `await pool.connect()` could resume and listen, and the "terminating connection" that followed in that packet was uncaught.
  // The work on a lost connection still fails (its statement, or the next one, rejects) and is answered by its caller.
  const connectionLost = (err) => log.warn('db.connection_lost', { code: err?.code });
  pool.on('connect', (client) => client.on('error', connectionLost));
  // The pool repeats an idle client's error as its own; the client's listener above has logged it already.
  pool.on('error', () => {});
  const query = async (sql, params = []) => (await pool.query(sql, params)).rows;
  return {
    kind: 'postgres',
    query,
    exec: (sql) => pool.query(sql),
    async tx(fn, start = '') {
      const client = await pool.connect();
      let dead = false;
      try {
        await client.query(start ? `BEGIN; ${start}` : 'BEGIN');
        const result = await fn({
          query: async (sql, params = []) => (await client.query(sql, params)).rows,
          exec: (sql) => client.query(sql),
        });
        await client.query('COMMIT');
        return result;
      } catch (err) {
        // A connection that can't even roll back is gone: it must not go back in the pool.
        await client.query('ROLLBACK').catch(() => {
          dead = true;
        });
        throw err;
      } finally {
        client.release(dead);
      }
    },
    close: () => pool.end(),
    connections: () => ({ total: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount }),
  };
}

/**
 * A query on PGlite runs synchronously in this thread, and PGlite hands its lock to the next query with a promise, so a
 * queue of queries runs back to back in microtasks and the event loop never reaches its timers or sockets until the queue
 * is empty (seconds, with a worker busy). Anything waiting on the network meanwhile, such as a call to Meta with its
 * timeout running, would be charged for the database's work. A Postgres server answers over a socket, so the loop turns
 * between queries there; each statement here waits for a turn of the loop first, to behave the same way.
 */
const loopTurn = () => new Promise((resolve) => { setImmediate(resolve); });

/** The query PGlite makes at start to give every array type a parser (its _initArrayTypes): each element type and its array type. */
const ARRAY_TYPES = `SELECT b.oid, b.typarray FROM pg_catalog.pg_type a LEFT JOIN pg_catalog.pg_type b ON b.oid = a.typelem
  WHERE a.typcategory = 'A' GROUP BY b.oid, b.typarray ORDER BY b.oid`;

/**
 * PGlite (0.2) copies an instance's whole parser table into a new object for every result it returns, a statement's or a
 * BEGIN's (parseResults: { ...this.parsers }). At start it adds a parser for every array type, ~300 entries under sparse
 * type ids, and V8 copies an object like that one entry at a time: ~0.4 ms of every statement, about a fifth of all the
 * time a 3,000-comment intake spent (C-09, R21-C09). A type with no entry in the instance's table is parsed with PGlite's
 * default table (types.parsers), which the instance's table starts as a copy of. So the default entries are left to that
 * table, and each array type's parser moves there, built as PGlite builds it (its array parser over the element type's
 * parser, looked up when a value is parsed). Every type is parsed by the same function as before; only the copy is gone.
 * An entry this instance was given beyond those (none is, here) stays on it.
 */
async function compactParsers(pg, types) {
  const defaults = types.parsers;
  const arrays = new Set();
  for (const { oid, typarray: array } of (await pg.query(ARRAY_TYPES)).rows) {
    if (oid == null || array == null || !pg.parsers[array]) continue;
    arrays.add(String(array));
    defaults[array] = (value) => types.arrayParser(value, defaults[oid], array);
  }
  const own = Object.entries(pg.parsers).filter(([key, parse]) => !arrays.has(key) && defaults[key] !== parse);
  pg.parsers = Object.fromEntries(own);
}

async function openPglite(dataDir) {
  const { PGlite, types } = await import('@electric-sql/pglite');
  if (dataDir) fs.mkdirSync(dataDir, { recursive: true });
  const pg = dataDir ? new PGlite(dataDir) : new PGlite();
  await pg.waitReady;
  await compactParsers(pg, types);
  const wrap = (runner) => async (sql, params = []) => {
    await loopTurn();
    return normalize((await runner.query(sql, params)).rows);
  };
  const execOn = (runner) => async (sql) => {
    await loopTurn();
    return runner.exec(sql);
  };
  return {
    kind: 'pglite',
    query: wrap(pg),
    exec: execOn(pg),
    tx: (fn, start = '') => pg.transaction(async (t) => {
      if (start) await t.exec(start);
      return fn({ query: wrap(t), exec: execOn(t) });
    }),
    close: () => pg.close(),
  };
}

// PGlite returns bytea as Uint8Array; pg returns Buffer. Normalize to Buffer.
function normalize(rows) {
  for (const row of rows) {
    for (const [k, v] of Object.entries(row)) {
      if (v instanceof Uint8Array && !Buffer.isBuffer(v)) row[k] = Buffer.from(v);
    }
  }
  return rows;
}
