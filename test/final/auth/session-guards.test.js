// R22 (Stryker gaps in src/auth.js): the sign-in failure limit when it is counted in the cache (no database), where a
// signed-in session's next address may lead, which requests may open a session, the CSRF check on cookie sessions, the
// cookies a sign-in sets, the role guards, and which bearer tokens are honoured. Everything here runs on fakes and a clock
// the test moves, so the file takes well under a second (the one database case aside).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAuth, createPlatformAuth, isSameOrigin, requirePlatformRole, safeNext, sameOriginOnly } from '../../../src/auth.js';
import { createRateLimit } from '../../../src/platform/rate-limit.js';
import { openTestDb } from '../../helpers.js';

const SECRET = 's'.repeat(32);
const MINUTE = 60_000;

/** A cache that honours each entry's time to live against Date.now(), as Redis does against its own clock. */
function ttlCache() {
  const map = new Map();
  return {
    async get(key) {
      const e = map.get(key);
      if (!e || Date.now() >= e.expiresAt) return null;
      return structuredClone(e.value);
    },
    async set(key, value, ttlSeconds) {
      map.set(key, { value: structuredClone(value), expiresAt: Date.now() + ttlSeconds * 1000 });
    },
    async del(key) {
      map.delete(key);
    },
  };
}

/** A clock the test moves. */
function clock(t, start = Date.UTC(2026, 11, 6, 10, 0, 0)) {
  let now = start;
  t.mock.method(Date, 'now', () => now);
  return { at: (ms) => (now = start + ms) };
}

function fakeReq({ ip = '198.51.100.7', method = 'GET', url = '/', headers = {}, body, ...rest } = {}) {
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return { ip, method, originalUrl: url, secure: true, headers: lower, body, get: (name) => lower[name.toLowerCase()], ...rest };
}

function fakeRes() {
  const res = {
    statusCode: 200,
    locals: {},
    cookies: [],
    cleared: [],
    sent: null,
    body: null,
    redirectedTo: null,
    status(code) { res.statusCode = code; return res; },
    json(body) { res.body = body; res.kind = 'json'; return res; },
    send(body) { res.sent = body; res.kind = 'text'; return res; },
    redirect(to) { res.redirectedTo = to; return res; },
    cookie(name, value, options) { res.cookies.push({ name, value, options }); },
    clearCookie(name, options) { res.cleared.push({ name, options }); },
  };
  return res;
}

/** Runs a middleware and says whether it let the request through. */
async function passes(mw, req, res = fakeRes()) {
  let through = false;
  await mw(req, res, () => { through = true; });
  return { through, res };
}

const limiterMakers = [
  ['business sign-in', (cache) => createAuth({ secret: SECRET, users: {}, sessions: {}, tenants: {}, cache })],
  ['platform console', (cache) => createPlatformAuth({ secret: SECRET, platformUsers: {}, cache })],
];

for (const [who, make] of limiterMakers) {
  test(`${who}, counted in the cache: an address is stopped at its tenth failure, for fifteen minutes from its first`, async (t) => {
    const { at } = clock(t);
    const auth = make(ttlCache());
    const req = fakeReq({ ip: '203.0.113.10' });
    at(0);
    await auth.recordFailure(req);
    at(10 * MINUTE);
    for (let i = 0; i < 8; i++) await auth.recordFailure(req);
    assert.equal(await auth.tooManyAttempts(req), false, 'nine failures leave the address its tenth try');
    await auth.recordFailure(req);
    assert.equal(await auth.tooManyAttempts(req), true, 'ten failures stop the address');
    assert.equal(await auth.tooManyAttempts(fakeReq({ ip: '203.0.113.11' })), false, 'another address is not stopped');
    at(15 * MINUTE - 1000);
    assert.equal(await auth.tooManyAttempts(req), true, 'still stopped just before fifteen minutes from the first failure');
    at(15 * MINUTE + 1);
    assert.equal(await auth.tooManyAttempts(req), false, 'the window runs from the first failure; later ones do not extend it');
  });

  test(`${who}, counted in the cache: takeTry allows exactly ten tries a window and giveBack returns one good try`, async (t) => {
    const { at } = clock(t);
    const auth = make(ttlCache());
    const req = fakeReq({ ip: '203.0.113.20' });
    at(0);
    await auth.giveBack(req); // nothing counted yet: nothing to give back, and no extra try comes of it
    assert.equal(await auth.takeTry(req), true);
    await auth.giveBack(req);
    await auth.giveBack(req); // a second give-back for one try does not make a credit
    for (let i = 1; i <= 10; i++) assert.equal(await auth.takeTry(req), true, `try ${i} of 10 is allowed`);
    assert.equal(await auth.takeTry(req), false, 'the eleventh try in the window is refused');
    at(5 * MINUTE);
    await auth.giveBack(req); // that eleventh try turned out well after all
    await auth.giveBack(req); // and so did the tenth
    at(6 * MINUTE); // a give-back keeps the address's count for the rest of its window
    assert.equal(await auth.takeTry(req), true, 'a try given back can be used again');
    assert.equal(await auth.takeTry(req), false, 'but only that one');
    at(14 * MINUTE);
    assert.equal(await auth.takeTry(req), false, 'giving a try back keeps the window that began with the first try');
    at(15 * MINUTE + 1);
    assert.equal(await auth.takeTry(req), true, 'a new window starts once fifteen minutes have passed');

    const other = fakeReq({ ip: '203.0.113.21' });
    at(20 * MINUTE);
    for (let i = 0; i < 11; i++) await auth.takeTry(other);
    at(30 * MINUTE);
    await auth.giveBack(other);
    assert.equal(await auth.tooManyAttempts(other), true, 'ten tries still counted after one is given back');
    at(35 * MINUTE + 1);
    assert.equal(await auth.tooManyAttempts(other), false, 'a give-back does not stretch the window past fifteen minutes');
  });
}

test('business sign-in, counted in the cache: clearing an address lets it try again', async (t) => {
  clock(t);
  const auth = createAuth({ secret: SECRET, users: {}, sessions: {}, tenants: {}, cache: ttlCache() });
  const req = fakeReq({ ip: '203.0.113.30' });
  for (let i = 0; i < 10; i++) await auth.recordFailure(req);
  assert.equal(await auth.tooManyAttempts(req), true);
  await auth.clearFailures(req);
  assert.equal(await auth.tooManyAttempts(req), false);
});

test('counted in the database: a seller password change clears its address, nothing clears the console count early', async (t) => {
  const db = await openTestDb();
  t.after(() => db.close().catch(() => {}));
  const rateLimit = createRateLimit({ db });
  const business = createAuth({ secret: SECRET, users: {}, sessions: {}, tenants: {}, cache: ttlCache(), rateLimit });
  const platform = createPlatformAuth({ secret: SECRET, platformUsers: {}, cache: ttlCache(), rateLimit });
  const req = fakeReq({ ip: '203.0.113.40' });
  for (let i = 0; i < 10; i++) await business.recordFailure(req);
  assert.equal(await business.tooManyAttempts(req), true);
  assert.equal(await platform.tooManyAttempts(req), false, 'business sign-in failures are not counted against the console');
  await business.clearFailures(req);
  assert.equal(await business.tooManyAttempts(req), false, 'the business count is cleared');
  for (let i = 0; i < 10; i++) await platform.recordFailure(req);
  await platform.clearFailures(req);
  assert.equal(await platform.tooManyAttempts(req), true, 'the console count is not cleared early');
});

test('safeNext keeps a sign-in on this site, off the login page, and falls back otherwise', () => {
  assert.equal(safeNext('/orders?page=2&status=paid#top'), '/orders?page=2&status=paid#top');
  assert.equal(safeNext('/products/12/edit'), '/products/12/edit');
  assert.equal(safeNext('/settings/team/login'), '/settings/team/login', 'only the login page itself is refused');
  assert.equal(safeNext('//evil.example/x'), '/', 'a protocol-relative address leaves the site');
  assert.equal(safeNext('https://evil.example/'), '/');
  assert.equal(safeNext('/login'), '/');
  assert.equal(safeNext('/login?next=/orders'), '/', 'no loop back to the login page');
  assert.equal(safeNext('/a b'), '/');
  assert.equal(safeNext('/<script>'), '/');
  assert.equal(safeNext(['/orders']), '/', 'only a string is an address');
  assert.equal(safeNext(undefined, '/home'), '/home');
  assert.equal(safeNext('//x', '/account'), '/account');
});

test('a sign-in may only come from this site: no origin, or this very host', async () => {
  const host = 'shop.example.in';
  const from = (headers) => fakeReq({ method: 'POST', headers: { host, ...headers } });
  assert.equal(isSameOrigin(from({})), true, 'an app or a test names no origin');
  assert.equal(isSameOrigin(from({ origin: `https://${host}` })), true);
  assert.equal(isSameOrigin(from({ origin: 'https://evil.example' })), false);
  assert.equal(isSameOrigin(from({ referer: 'https://evil.example/page' })), false, 'the referer stands in for a missing origin');
  assert.equal(isSameOrigin(from({ referer: `https://${host}/login` })), true);
  assert.equal(isSameOrigin(from({ origin: 'not a web address' })), false, 'an origin that is no address is not this site');

  const ok = await passes(sameOriginOnly, from({ origin: `https://${host}` }));
  assert.equal(ok.through, true);
  const bad = await passes(sameOriginOnly, from({ origin: 'https://evil.example' }));
  assert.equal(bad.through, false);
  assert.equal(bad.res.statusCode, 403);
  assert.match(String(bad.res.sent), /log in/i);
});

/** A business's auth over in-memory sessions: cookie sessions by token, bearer tokens by token and kind. */
function businessWorld({ passwordLogin = false } = {}) {
  const users = new Map([[1, { id: 1, role: 'owner', name: 'Owner' }], [2, { id: 2, role: 'staff', name: 'Staff' }]]);
  const cookieSessions = new Map();
  const tokens = new Map();
  const revoked = [];
  let next = 0;
  const sessions = {
    async create(userId) {
      const token = `cookie-${++next}`;
      cookieSessions.set(token, { userId });
      return token;
    },
    async find(token) { return cookieSessions.get(token) ?? null; },
    async revoke(token) { revoked.push(token); cookieSessions.delete(token); },
  };
  const tenants = {
    async findSession(token, kinds) {
      const s = tokens.get(token);
      return s && kinds.includes(s.kind) ? s : null;
    },
  };
  const auth = createAuth({ secret: SECRET, users: { get: async (id) => users.get(id) ?? null }, sessions, tenants, cache: ttlCache(), passwordLogin });
  return { auth, users, cookieSessions, tokens, revoked };
}

const withCookie = (token, extra = {}) => fakeReq({ headers: { cookie: `theme=dark; sid=${encodeURIComponent(token)}` }, ...extra });

test('a sign-in sets an http-only, same-site, whole-site cookie for thirty days and loads that user on the next request', async () => {
  const { auth } = businessWorld();
  const res = fakeRes();
  const csrf = await auth.login(fakeReq({ method: 'POST' }), res, { id: 1 });
  assert.equal(res.cookies.length, 1);
  const [{ name, value, options }] = res.cookies;
  assert.equal(name, 'sid');
  assert.deepEqual(options, { httpOnly: true, sameSite: 'lax', secure: true, path: '/', maxAge: 30 * 86_400_000 });

  const req = withCookie(value);
  const { through, res: res2 } = await passes(auth.load, req);
  assert.equal(through, true);
  assert.equal(req.user.id, 1);
  assert.equal(res2.locals.user.id, 1);
  assert.equal(req.sessionToken, value);
  assert.equal(req.csrf, csrf, 'the page gets the CSRF token login returned');
  assert.equal(res2.locals.csrf, csrf);
  assert.equal(req.session.kind, 'cookie');

  const other = await auth.login(fakeReq({ method: 'POST' }), fakeRes(), { id: 2 });
  assert.notEqual(other, csrf, 'each session has its own CSRF token');
});

test('no cookie, an unknown cookie or one that cannot be decoded is nobody, with no CSRF token', async () => {
  const { auth } = businessWorld();
  for (const req of [fakeReq(), withCookie('cookie-999'), fakeReq({ headers: { cookie: 'sid=%E0%A4%A' } })]) {
    const { through, res } = await passes(auth.load, req);
    assert.equal(through, true);
    assert.equal(req.user, null);
    assert.equal(req.csrf, '');
    assert.equal(req.sessionToken, '');
    assert.equal(req.session, null);
    assert.equal(res.locals.user, null);
  }
});

test('a session Bhava\'s team opened inside a business works only on the API contract\'s routes', async () => {
  const { auth, cookieSessions } = businessWorld();
  cookieSessions.set('op-1', { userId: 1, impersonationId: 7 });
  cookieSessions.set('svc-1', { userId: 1, serviceSessionId: 9 });
  for (const token of ['op-1', 'svc-1']) {
    const page = withCookie(token, { url: '/dashboard' });
    await passes(auth.load, page);
    assert.equal(page.user, null, `${token}: no page outside the API`);
    const api = withCookie(token, { url: '/api/v1/orders' });
    await passes(auth.load, api);
    assert.equal(api.user?.id, 1, `${token}: the contract route is open`);
    assert.ok(api.session.operatorRef, 'the router is told who opened it');
  }
  const own = withCookie('cookie-x', { url: '/dashboard' });
  cookieSessions.set('cookie-x', { userId: 2 });
  await passes(auth.load, own);
  assert.equal(own.user?.id, 2, 'the business\'s own session opens pages');
  assert.equal(own.session.operatorRef, undefined);
});

test('on a business\'s host the cookie is looked up among that business\'s sessions, not the platform host\'s', async () => {
  const { auth, tokens } = businessWorld();
  tokens.set('app-cookie', { kind: 'cookie', tenant: { id: 5 }, userId: 1 });
  const onBusinessHost = withCookie('app-cookie');
  await passes(auth.load, onBusinessHost);
  assert.equal(onBusinessHost.user, null);
  const onAppHost = withCookie('app-cookie', { appHost: true });
  await passes(auth.load, onAppHost);
  assert.equal(onAppHost.user?.id, 1);
});

test('a cookie session\'s POST needs its CSRF token; reads, bearer requests and guests do not', async () => {
  const { auth } = businessWorld();
  const res0 = fakeRes();
  const csrf = await auth.login(fakeReq({ method: 'POST' }), res0, { id: 1 });
  const token = res0.cookies[0].value;
  const signedIn = async (extra) => {
    const req = withCookie(token, extra);
    await passes(auth.load, req);
    return req;
  };
  for (const method of ['GET', 'HEAD']) assert.equal((await passes(auth.checkCsrf, await signedIn({ method }))).through, true, method);
  assert.equal((await passes(auth.checkCsrf, await signedIn({ method: 'POST', headers: { cookie: `sid=${token}`, 'x-csrf-token': csrf } }))).through, true, 'header');
  assert.equal((await passes(auth.checkCsrf, await signedIn({ method: 'POST', body: { _csrf: csrf } }))).through, true, 'form field');

  const missing = await passes(auth.checkCsrf, await signedIn({ method: 'POST' }));
  assert.equal(missing.through, false, 'a POST with no body and no header is refused, not a crash');
  assert.equal(missing.res.statusCode, 403);
  assert.equal(missing.res.kind, 'text');
  assert.match(String(missing.res.sent), /expired/);

  const wrong = await passes(auth.checkCsrf, await signedIn({ method: 'POST', body: { _csrf: 'x'.repeat(csrf.length) } }));
  assert.equal(wrong.through, false);

  const api = await passes(auth.checkCsrf, await signedIn({ method: 'POST', url: '/api/v1/orders' }));
  assert.equal(api.through, false);
  assert.equal(api.res.statusCode, 403);
  assert.equal(api.res.body.code, 'forbidden', 'the API answers in its own error shape');

  assert.equal((await passes(auth.checkCsrf, fakeReq({ method: 'POST' }))).through, true, 'a guest has no session to protect');
  const bearer = await signedIn({ method: 'POST' });
  bearer.bearer = true;
  assert.equal((await passes(auth.checkCsrf, bearer)).through, true, 'a bearer request carries no cookie to ride on');
});

test('signing out ends the session in the store and clears the cookie for the whole site', async () => {
  const { auth, revoked } = businessWorld();
  const res0 = fakeRes();
  await auth.login(fakeReq({ method: 'POST' }), res0, { id: 1 });
  const token = res0.cookies[0].value;
  const req = withCookie(token);
  await passes(auth.load, req);
  const res = fakeRes();
  await auth.logout(req, res);
  assert.deepEqual(revoked, [token]);
  assert.deepEqual(res.cleared, [{ name: 'sid', options: { path: '/' } }]);
  const after = withCookie(token);
  await passes(auth.load, after);
  assert.equal(after.user, null, 'the cookie no longer opens anything');
  await auth.logout(fakeReq(), fakeRes());
  assert.deepEqual(revoked, [token], 'a guest signing out revokes nothing');
});

test('requireUser sends a guest\'s page view to the login page and refuses a guest\'s POST', async () => {
  const { auth } = businessWorld();
  const page = await passes(auth.requireUser, fakeReq({ url: '/orders?x=1' }));
  assert.equal(page.through, false);
  assert.equal(page.res.redirectedTo, `/login?next=${encodeURIComponent('/orders?x=1')}`);
  const post = await passes(auth.requireUser, fakeReq({ method: 'POST', url: '/orders' }));
  assert.equal(post.through, false);
  assert.equal(post.res.statusCode, 401);
  assert.ok(post.res.body.error);
  assert.equal((await passes(auth.requireUser, fakeReq({ user: { id: 1 } }))).through, true);
});

test('requireRole lets in only the named roles and tells everyone else the right thing', async () => {
  const { auth } = businessWorld();
  const ownersOnly = auth.requireRole('owner', 'manager');
  assert.equal((await passes(ownersOnly, fakeReq({ user: { id: 1, role: 'owner' } }))).through, true);
  assert.equal((await passes(ownersOnly, fakeReq({ user: { id: 3, role: 'manager' }, method: 'POST' }))).through, true);

  const staffPost = await passes(ownersOnly, fakeReq({ user: { id: 2, role: 'staff' }, method: 'POST' }));
  assert.equal(staffPost.through, false);
  assert.equal(staffPost.res.statusCode, 403);
  assert.ok(staffPost.res.body.error);
  const guestPost = await passes(ownersOnly, fakeReq({ method: 'DELETE' }));
  assert.equal(guestPost.through, false);
  assert.equal(guestPost.res.statusCode, 401);

  const staffPage = await passes(ownersOnly, fakeReq({ user: { id: 2, role: 'staff' }, url: '/settings' }));
  assert.equal(staffPage.through, false);
  assert.equal(staffPage.res.redirectedTo, '/account');
  const guestPage = await passes(ownersOnly, fakeReq({ url: '/settings' }));
  assert.equal(guestPage.through, false);
  assert.equal(guestPage.res.redirectedTo, `/login?next=${encodeURIComponent('/settings')}`);
});

test('bearer tokens: none means carry on, a bad one is refused, and the Phase 0 token only while password login is on', async () => {
  for (const passwordLogin of [false, true]) {
    const { auth, tokens, users } = businessWorld({ passwordLogin });
    tokens.set('acc', { kind: 'access', tenant: { id: 5 }, userId: 1, familyId: 'f1', deviceId: 'd1', fresh: true });
    tokens.set('old', { kind: 'bearer', tenant: { id: 5 }, userId: 2 });
    tokens.set('gone', { kind: 'access', tenant: { id: 5 }, userId: 99 });
    users.delete(99);
    const bearer = (token) => fakeReq({ headers: token ? { authorization: `Bearer ${token}` } : {} });

    const none = bearer(null);
    assert.equal((await passes(auth.bearer, none)).through, true);
    assert.equal(none.user, undefined);

    const ok = bearer('acc');
    const r = await passes(auth.bearer, ok);
    assert.equal(r.through, true);
    assert.equal(ok.user.id, 1);
    assert.equal(r.res.locals.user.id, 1);
    assert.equal(ok.bearer, true);
    assert.equal(ok.csrf, '');
    assert.deepEqual(ok.session, { kind: 'access', familyId: 'f1', deviceId: 'd1', fresh: true, freshUntil: null });

    for (const token of ['nope', 'gone']) {
      const req = bearer(token);
      const bad = await passes(auth.bearer, req);
      assert.equal(bad.through, false, token);
      assert.equal(bad.res.statusCode, 401);
      assert.equal(bad.res.body.code, 'unauthorized');
    }

    const phase0 = bearer('old');
    const p = await passes(auth.bearer, phase0);
    assert.equal(p.through, passwordLogin, `the Phase 0 token with password login ${passwordLogin ? 'on' : 'off'}`);
    if (!passwordLogin) assert.equal(p.res.statusCode, 401);
  }
});

function platformWorld() {
  const users = new Map();
  const revoked = [];
  let n = 0;
  const platformUsers = {
    async createSession(userId) {
      const token = `p-${++n}`;
      users.set(token, { id: userId, role: 'support' });
      return token;
    },
    async userForSession(token) { return users.get(token) ?? null; },
    async revokeSession(token) { revoked.push(token); users.delete(token); },
  };
  return { auth: createPlatformAuth({ secret: SECRET, platformUsers, cache: ttlCache() }), revoked };
}

test('the console\'s session: strict same-site cookie for seven days, its own CSRF per session, and sign-out ends it', async () => {
  const { auth, revoked } = platformWorld();
  const res = fakeRes();
  const csrf = await auth.login(fakeReq({ method: 'POST' }), res, { id: 4 });
  const [{ name, value, options }] = res.cookies;
  assert.equal(name, 'psid');
  assert.deepEqual(options, { httpOnly: true, sameSite: 'strict', secure: true, path: '/', maxAge: 7 * 86_400_000 });
  const res2 = fakeRes();
  const csrf2 = await auth.login(fakeReq({ method: 'POST' }), res2, { id: 5 });
  assert.notEqual(csrf, csrf2, 'each console session has its own CSRF token');

  const load = async (token, extra = {}) => {
    const req = fakeReq({ headers: { cookie: token ? `psid=${token}` : '' }, ...extra });
    await passes(auth.load, req);
    return req;
  };
  const guest = await load(null);
  assert.equal(guest.platformUser, null);
  assert.equal(guest.platformSessionToken, '');
  assert.equal(guest.platformCsrf, '');

  const me = await load(value);
  assert.equal(me.platformUser.id, 4);
  assert.equal(me.platformCsrf, csrf);

  const post = (extra) => load(value, { method: 'POST', ...extra });
  assert.equal((await passes(auth.checkCsrf, await post({ headers: { cookie: `psid=${value}`, 'x-csrf-token': csrf } }))).through, true);
  assert.equal((await passes(auth.checkCsrf, await post({ body: { _csrf: csrf } }))).through, true);
  const refused = await passes(auth.checkCsrf, await post({ body: { _csrf: csrf2 } }));
  assert.equal(refused.through, false, 'another console session\'s token does not pass');
  assert.equal(refused.res.statusCode, 403);
  assert.ok(refused.res.body.error);
  const bare = await passes(auth.checkCsrf, await post({}));
  assert.equal(bare.through, false, 'no token and no body is refused, not a crash');
  assert.equal((await passes(auth.checkCsrf, await load(value))).through, true, 'a read needs no token');
  assert.equal((await passes(auth.checkCsrf, await load(null, { method: 'POST' }))).through, true, 'nobody signed in');

  const out = fakeRes();
  await auth.logout(me, out);
  assert.deepEqual(revoked, [value]);
  assert.deepEqual(out.cleared, [{ name: 'psid', options: { path: '/' } }]);
  assert.equal((await load(value)).platformUser, null);
  await auth.logout(guest, fakeRes());
  assert.deepEqual(revoked, [value], 'a guest signing out revokes nothing');
});

test('requirePlatformRole: nobody signed in is 401, the wrong role is 403, the right one passes', async () => {
  const guard = requirePlatformRole('admin', 'support');
  const none = await passes(guard, fakeReq());
  assert.equal(none.res.statusCode, 401);
  assert.equal(none.through, false);
  const wrong = await passes(guard, fakeReq({ platformUser: { role: 'viewer' } }));
  assert.equal(wrong.res.statusCode, 403);
  assert.equal(wrong.through, false);
  assert.equal((await passes(guard, fakeReq({ platformUser: { role: 'support' } }))).through, true);
});
