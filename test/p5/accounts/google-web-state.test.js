// R22 (Stryker gaps in src/modules/accounts/google-web.js): the browser sign-in with Google on the sign-in host. Its state
// is signed together with this browser's cookie, lives ten minutes and opens one callback; every refusal goes back with
// expired, denied or failed and says nothing more; a success opens the console here, or hands a code to the app or to
// a link in progress. Runs on a fake Google and in-memory people, hand-offs and limits, so it takes about a second.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import { ApiError } from '../../../src/contracts/api/index.js';
import { googleWebRoutes } from '../../../src/modules/accounts/google-web.js';

const HOST = '127.0.0.1';
const CHALLENGE = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';
let server;
let port;
let state;

function memoryLimits() {
  const hits = new Map();
  return {
    async hit(scope, subject, { limit }) {
      const key = `${scope}\n${subject}`;
      hits.set(key, (hits.get(key) ?? 0) + 1);
      return { allowed: hits.get(key) <= limit };
    },
  };
}

function freshState() {
  return {
    configured: true,
    users: new Map(), // code -> who
    nonces: [],
    signInError: null,
    opened: [],
    openError: null,
    handoffs: [],
    made: [],
  };
}

before(async () => {
  state = freshState();
  const google = {
    get configured() { return state.configured; },
    authorizeUrl: ({ redirectUri, state: s, nonce }) => `https://accounts.example/o/auth?${new URLSearchParams({ redirect_uri: redirectUri, state: s, nonce })}`,
    async signIn({ code, nonce }) {
      if (state.signInError) throw state.signInError;
      state.nonces.push(nonce);
      return state.users.get(code);
    },
  };
  const ctx = { config: { sessionSecret: 'g'.repeat(32), platformAppHost: HOST }, google: { signIn: google }, platform: { rateLimit: memoryLimits() } };
  const people = { async findOrMake(identity) { state.made.push(identity); return { personId: 77, created: false }; } };
  const handoffs = { async create(h) { state.handoffs.push(h); return `hand/off ${state.handoffs.length}`; } };
  const opener = {
    async open(args) {
      if (state.openError) throw state.openError;
      state.opened.push({ personId: args.personId, transport: args.transport, checkOrigin: args.checkOrigin });
      args.res.cookie('sid', 'session-token');
    },
  };
  const app = express();
  googleWebRoutes(app, ctx, { people, handoffs, opener });
  app.use((req, res) => res.status(404).send('not here'));
  app.use((err, req, res, _next) => res.status(500).send('fault'));
  server = http.createServer(app);
  await new Promise((r) => server.listen(0, HOST, r));
  port = server.address().port;
});
after(() => new Promise((r) => server.close(r)));

/** One GET with full control of the Host and Cookie headers; redirects are not followed. */
function get(path, { host = `${HOST}:${port}`, cookie } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: HOST, port, path, method: 'GET', headers: { host, ...(cookie ? { cookie } : {}) } }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body, location: res.headers.location ?? '' }));
    });
    req.on('error', reject);
    req.end();
  });
}

const setCookies = (res) => res.headers['set-cookie'] ?? [];
const stateCookie = (res) => setCookies(res).find((c) => c.startsWith('bhava_gstate='));

/** Starts a sign-in; returns the browser's state cookie (name=value) and the state Google would hand back. */
async function start(query) {
  const res = await get(`/auth/google/start?${new URLSearchParams(query)}`);
  assert.equal(res.status, 303, res.body);
  const url = new URL(res.location);
  return { res, cookie: stateCookie(res).split(';')[0], state: url.searchParams.get('state'), nonce: url.searchParams.get('nonce'), url };
}

const callback = (params, cookie) => get(`/auth/google/callback?${new URLSearchParams(params)}`, { cookie });

test('the sign-in routes exist only on the sign-in host', async () => {
  const res = await get('/signin', { host: 'shop.example.in' });
  assert.equal(res.status, 404);
  assert.equal((await get('/auth/google/start', { host: 'shop.example.in' })).status, 404);
});

test('the sign-in page is never cached or framed, and shows only the refusal it knows', async () => {
  const res = await get('/signin?error=expired');
  assert.equal(res.status, 200);
  assert.equal(res.headers['cache-control'], 'no-store');
  assert.match(res.headers['content-security-policy'], /frame-ancestors 'none'/);
  assert.match(res.headers['content-type'], /text\/html/);
  assert.match(res.body, /took too long/);
  const twice = await get('/signin?error=expired&error=denied');
  assert.doesNotMatch(twice.body, /took too long|cancelled/, 'a repeated error parameter is no error');
});

test('a start that is not complete is refused; Google not set up goes back with failed', async (t) => {
  for (const q of ['purpose=link&target=web', 'target=app', 'target=elsewhere']) {
    const res = await get(`/auth/google/start?${q}`);
    assert.equal(res.status, 400, q);
  }
  state.configured = false;
  t.after(() => { state.configured = true; });
  assert.equal((await get('/auth/google/start?target=web')).location, '/signin?error=failed');
  assert.equal((await get(`/auth/google/start?target=app&challenge=${CHALLENGE}`)).location, 'bhavabusiness://auth/callback?error=failed');
});

test('a start sets this browser\'s state cookie for ten minutes on the Google paths only, and sends to Google with a nonce', async () => {
  const { res, cookie, state: s, nonce, url } = await start({ target: 'web' });
  assert.equal(res.headers['cache-control'], 'no-store');
  const full = stateCookie(res);
  assert.match(full, /HttpOnly/);
  assert.match(full, /SameSite=Lax/);
  assert.match(full, /Path=\/auth\/google(;|$)/);
  assert.match(full, /Max-Age=600/);
  assert.ok(cookie.length > 'bhava_gstate='.length);
  assert.ok(s && s.length <= 200, 'the state fits the callback\'s 200 characters');
  assert.ok(nonce);
  assert.equal(url.searchParams.get('redirect_uri'), `http://${HOST}:${port}/auth/google/callback`);
});

test('a web sign-in: the callback opens the console session here and goes to the page asked for', async () => {
  state.users.set('code-web', { sub: 'g-1', email: 'u@example.in', emailVerified: true, name: 'U' });
  const s = await start({ target: 'web', next: '/admin/orders' });
  const res = await callback({ state: s.state, code: 'code-web' }, `theme=dark; ${s.cookie}; lang=hi`);
  assert.equal(res.status, 303);
  assert.equal(res.location, '/admin/orders');
  assert.equal(res.headers['cache-control'], 'no-store');
  assert.deepEqual(state.opened.at(-1), { personId: 77, transport: 'cookie', checkOrigin: false });
  assert.deepEqual(state.made.at(-1), { kind: 'google', subject: 'g-1', email: 'u@example.in', name: 'U' });
  assert.equal(state.nonces.at(-1), s.nonce, 'the ID token must carry the nonce this sign-in sent');
  assert.ok(setCookies(res).some((c) => /^bhava_gstate=;/.test(c) && /Path=\/auth\/google/.test(c)), 'the state cookie is cleared');

  state.users.set('code-unverified', { sub: 'g-2', email: 'x@example.in', emailVerified: false, name: 'X' });
  const s2 = await start({ target: 'web' });
  const res2 = await callback({ state: s2.state, code: 'code-unverified' }, s2.cookie);
  assert.equal(res2.location, '/admin', 'no page asked for: the console');
  assert.equal(state.made.at(-1).email, '', 'an email Google has not verified is not kept');
});

test('the state opens one callback only, and only in the browser that started it', async () => {
  state.users.set('code-once', { sub: 'g-3', email: '', emailVerified: false, name: '' });
  const a = await start({ target: 'web' });
  const b = await start({ target: 'web' });
  assert.equal((await callback({ state: a.state, code: 'code-once' }, b.cookie)).location, '/signin?error=expired', 'another browser\'s cookie');
  assert.equal((await callback({ state: a.state, code: 'code-once' })).location, '/signin?error=expired', 'no cookie');
  const [id, sig] = a.state.split('.');
  const flipped = `${id}.${sig.slice(0, -1)}${sig.endsWith('A') ? 'B' : 'A'}`;
  assert.equal((await callback({ state: flipped, code: 'code-once' }, a.cookie)).location, '/signin?error=expired', 'a forged signature');
  assert.equal((await callback({ state: `${id}.`, code: 'code-once' }, a.cookie)).location, '/signin?error=expired', 'no signature');
  assert.equal((await callback({ state: id, code: 'code-once' }, a.cookie)).location, '/signin?error=expired', 'no dot at all');
  assert.equal((await callback({ state: `${id}.${sig}x`, code: 'code-once' }, a.cookie)).location, '/signin?error=expired', 'a longer signature');
  const opens = state.opened.length;
  assert.equal((await callback({ state: a.state, code: 'code-once' }, a.cookie)).location, '/admin');
  assert.equal((await callback({ state: a.state, code: 'code-once' }, a.cookie)).location, '/signin?error=expired', 'spent');
  assert.equal(state.opened.length, opens + 1);
});

test('a state cookie whose contents were changed, or another sign-in\'s id under a valid MAC, is refused', async () => {
  const a = await start({ target: 'web' });
  const [name, value] = [a.cookie.slice(0, a.cookie.indexOf('=')), decodeURIComponent(a.cookie.slice(a.cookie.indexOf('=') + 1))];
  const [nonce] = value.split('~');
  const forged = `${nonce}~${Buffer.from(JSON.stringify({ i: 'x', t: 'web', p: 'signin', c: '', n: '/evil', e: Date.now() + 600_000 })).toString('base64url')}`;
  const res = await callback({ state: a.state, code: 'whatever' }, `${name}=${encodeURIComponent(forged)}`);
  assert.equal(res.location, '/signin?error=expired');
  const broken = await callback({ state: a.state, code: 'whatever' }, `${name}=%E0%A4%A`);
  assert.equal(broken.location, '/signin?error=expired', 'a cookie that cannot be decoded');
});

test('a state older than ten minutes is expired', async (t) => {
  state.users.set('code-late', { sub: 'g-4', email: '', emailVerified: false, name: '' });
  const s = await start({ target: 'web' });
  const real = Date.now();
  t.mock.method(Date, 'now', () => real + 10 * 60_000 + 1000);
  assert.equal((await callback({ state: s.state, code: 'code-late' }, s.cookie)).location, '/signin?error=expired');
  t.mock.restoreAll();
  const s2 = await start({ target: 'web' });
  t.mock.method(Date, 'now', () => real + 9 * 60_000);
  assert.equal((await callback({ state: s2.state, code: 'code-late' }, s2.cookie)).location, '/admin', 'nine minutes on, still good');
});

test('cancelled at Google is denied, Google refusing is failed, and an app sign-in hears it on the app\'s address', async (t) => {
  const s = await start({ target: 'web' });
  assert.equal((await callback({ state: s.state, error: 'access_denied' }, s.cookie)).location, '/signin?error=denied');
  const s2 = await start({ target: 'web' });
  assert.equal((await callback({ state: s2.state }, s2.cookie)).location, '/signin?error=denied', 'no code');
  const s3 = await start({ target: 'app', challenge: CHALLENGE });
  assert.equal((await callback({ state: s3.state, error: 'access_denied' }, s3.cookie)).location, 'bhavabusiness://auth/callback?error=denied');
  const spent = await callback({ state: s3.state, error: 'access_denied' }, s3.cookie);
  assert.equal(spent.location, 'bhavabusiness://auth/callback?error=expired', 'a spent app state goes back to the app');

  state.signInError = Object.assign(new Error('bad token'), { kind: 'bad_signature' });
  t.after(() => { state.signInError = null; });
  const s4 = await start({ target: 'web' });
  assert.equal((await callback({ state: s4.state, code: 'any' }, s4.cookie)).location, '/signin?error=failed');
});

test('an app sign-in or a link gets a hand-off code bound to its challenge; the console is not opened', async () => {
  state.users.set('code-app', { sub: 'g-5', email: '', emailVerified: false, name: '' });
  const opens = state.opened.length;
  const s = await start({ target: 'app', challenge: CHALLENGE });
  const res = await callback({ state: s.state, code: 'code-app' }, s.cookie);
  assert.equal(res.location, `bhavabusiness://auth/callback?code=${encodeURIComponent('hand/off ' + state.handoffs.length)}`);
  assert.deepEqual(state.handoffs.at(-1), { personId: 77, challenge: CHALLENGE, purpose: 'signin' });

  const l = await start({ target: 'web', purpose: 'link', challenge: CHALLENGE, next: '/admin/settings?tab=signin' });
  const linked = await callback({ state: l.state, code: 'code-app' }, l.cookie);
  assert.equal(linked.location, `/admin/settings?tab=signin&linkCode=${encodeURIComponent('hand/off ' + state.handoffs.length)}`);
  assert.equal(state.handoffs.at(-1).purpose, 'link');
  const l2 = await start({ target: 'web', purpose: 'link', challenge: CHALLENGE });
  const linked2 = await callback({ state: l2.state, code: 'code-app' }, l2.cookie);
  assert.equal(linked2.location, `/admin?linkCode=${encodeURIComponent('hand/off ' + state.handoffs.length)}`);
  assert.equal(state.opened.length, opens, 'no console session for an app sign-in or a link');
});

test('a refusal from opening the session goes back as failed; a fault is a fault', async (t) => {
  state.users.set('code-open', { sub: 'g-6', email: '', emailVerified: false, name: '' });
  t.after(() => { state.openError = null; });
  state.openError = new ApiError('forbidden');
  const s = await start({ target: 'web' });
  assert.equal((await callback({ state: s.state, code: 'code-open' }, s.cookie)).location, '/signin?error=failed');
  state.openError = new Error('database down');
  const s2 = await start({ target: 'web' });
  assert.equal((await callback({ state: s2.state, code: 'code-open' }, s2.cookie)).status, 500);
});
