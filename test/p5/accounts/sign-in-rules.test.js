// R22 (Stryker gaps in src/modules/accounts/sign-in.js): the caps on code sends (per number, per number and address, per
// signed-in person, and a linked number's own cap), what a code request answers, which Apple email is kept, a refresh with
// no token, and how an Apple identity token is refused. The handlers run on in-memory codes and limits, so this is fast.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { IdTokenError } from '../../../src/adapters/oidc.js';
import { signInHandlers, verifyApple } from '../../../src/modules/accounts/sign-in.js';

/** platform.rateLimit counted in memory: a hit is allowed while the subject's hits stay within the limit. */
function memoryLimits() {
  const hits = new Map();
  return {
    async hit(scope, subject, { limit }) {
      const key = `${scope}\n${subject}`;
      const n = (hits.get(key) ?? 0) + 1;
      hits.set(key, n);
      return { allowed: n <= limit, hits: n, retryAfterMs: 0 };
    },
  };
}

/** Codes in memory: one waiting code per (number, purpose, person) until expireAll(); issue runs the caller's count first. */
function memoryCodes() {
  const live = new Map();
  const sent = [];
  const key = ({ subject, purpose, personId = null }) => `${subject}|${purpose}|${personId}`;
  let raced = false;
  return {
    sent,
    expireAll: () => live.clear(),
    /** The next issue finds a code another request made a moment ago, under the number's lock, and makes none. */
    raceNext: () => { raced = true; },
    async waiting(q) { return live.has(key(q)); },
    async issue({ subject, purpose, personId, asker, beforeIssue }) {
      if (raced) { raced = false; return null; }
      await beforeIssue('tx');
      live.set(key({ subject, purpose, personId }), { code: '123456', asker });
      return '123456';
    },
    async send({ subject, code, purpose }) { sent.push({ subject, code, purpose }); },
    async askedFrom({ subject, purpose, asker }) { return live.get(key({ subject, purpose }))?.asker === asker; },
    async check({ subject, purpose, code }) { return live.get(key({ subject, purpose }))?.code === code; },
  };
}

function world({ apple } = {}) {
  const codes = memoryCodes();
  const made = [];
  const opened = [];
  const rotated = [];
  const services = {
    codes,
    people: { async findOrMake(identity) { made.push(identity); return { personId: 42, created: false }; } },
    opener: { async open(args) { opened.push(args); return { opened: true, personId: args.personId, tenantId: args.tenantId ?? null }; } },
    review: { async check() { return { login: null }; } },
    tokens: { async rotate(token) { rotated.push(token); return { rotated: token }; } },
    handoffs: { async take() { return null; } },
  };
  const ctx = { platform: { rateLimit: memoryLimits() }, ...(apple === undefined ? {} : { apple }) };
  return { h: signInHandlers(ctx, services), ctx, codes, made, opened, rotated };
}

const reqFrom = (ip) => ({ ip, get: () => undefined, headers: {} });
const rateLimited = (err) => err.code === 'rate_limited';
const unauthorized = (err) => err.code === 'unauthorized';

test('a code request answers the same for every number, with the code\'s times and the other ways to sign in', async () => {
  const expected = { sent: true, channel: 'whatsapp', expiresInSeconds: 300, resendInSeconds: 30, alternatives: ['google'] };
  for (const apple of [undefined, {}, { signIn: { configured: false } }]) {
    const { h } = world({ apple });
    assert.deepEqual(await h['auth.start']({ body: { phone: '9876500011' }, req: reqFrom('203.0.113.1') }), expected);
  }
  const { h, codes } = world({ apple: { signIn: { configured: true } } });
  const answer = await h['auth.start']({ body: { phone: 'not a number' }, req: reqFrom('203.0.113.1') });
  assert.deepEqual(answer, { ...expected, alternatives: ['google', 'apple'] });
  assert.equal(codes.sent.length, 0, 'nothing is sent to a number that cannot be read');
});

test('a second request while a code waits sends nothing; a number gets five codes an hour, one address three of them', async () => {
  const { h, codes } = world();
  const start = (ip) => h['auth.start']({ body: { phone: '9876500012' }, req: reqFrom(ip) });
  await start('203.0.113.2');
  await start('203.0.113.2');
  assert.equal(codes.sent.length, 1, 'the waiting code is not sent again');
  codes.expireAll();
  codes.raceNext();
  await start('203.0.113.2');
  assert.equal(codes.sent.length, 1, 'a request that lost the race to make the code sends nothing');
  assert.deepEqual(codes.sent[0], { subject: '+919876500012', code: '123456', purpose: 'signin' });

  for (let i = 0; i < 2; i++) { codes.expireAll(); await start('203.0.113.2'); }
  codes.expireAll();
  await assert.rejects(() => start('203.0.113.2'), rateLimited, 'a fourth code from one address');
  codes.expireAll();
  await start('203.0.113.3');
  codes.expireAll();
  await start('203.0.113.4');
  assert.equal(codes.sent.length, 5);
  codes.expireAll();
  await assert.rejects(() => start('203.0.113.5'), rateLimited, 'a sixth code to the number in the hour');
});

test('a signed-in person\'s codes count per person, and a number being linked keeps its own cap', async () => {
  const { h, codes } = world();
  const send = (personId, purpose, subject = '+919876500013') => h.sendCode({ subject, purpose, personId });
  for (let i = 0; i < 5; i++) { codes.expireAll(); await send(1, 'reauth'); }
  codes.expireAll();
  await assert.rejects(() => send(1, 'reauth'), rateLimited, 'the person\'s sixth code in the hour');
  codes.expireAll();
  await send(2, 'reauth');
  codes.expireAll();
  await h['auth.start']({ body: { phone: '9876500013' }, req: reqFrom('203.0.113.6') });
  assert.equal(codes.sent.at(-1).purpose, 'signin', 'a person\'s re-auth codes do not use up the number\'s sign-in codes');

  // Five link codes to one number from two people use up that number's link cap, though neither person used up theirs.
  const target = '+919876500014';
  for (let i = 0; i < 3; i++) { codes.expireAll(); await send(3, 'link', target); }
  for (let i = 0; i < 2; i++) { codes.expireAll(); await send(4, 'link', target); }
  codes.expireAll();
  await assert.rejects(() => send(4, 'link', target), rateLimited);
  codes.expireAll();
  await send(5, 'reauth', target);
  assert.equal(codes.sent.at(-1).purpose, 'reauth', 're-auth to that number is not held by the link cap');
});

test('a wrong code is one refusal; a right one opens a session for the person with that number', async () => {
  const { h, opened, made } = world();
  const req = reqFrom('203.0.113.7');
  await h['auth.start']({ body: { phone: '9876500015' }, req });
  await assert.rejects(() => h['auth.verify']({ body: { phone: '9876500015', code: '000000' }, req, res: {} }), unauthorized);
  await assert.rejects(() => h['auth.verify']({ body: { phone: 'nope', code: '123456' }, req, res: {} }), unauthorized);
  assert.equal(opened.length, 0);
  const out = await h['auth.verify']({ body: { phone: '9876500015', code: '123456', tenantId: 9 }, req, res: {} });
  assert.deepEqual(out, { opened: true, personId: 42, tenantId: 9 });
  assert.deepEqual(made, [{ kind: 'phone', subject: '+919876500015' }]);
});

test('Sign in with Apple keeps the email only when Apple verified it and it is not a private relay address', async () => {
  const cases = [
    [{ emailVerified: true, privateEmail: false }, 'a@example.in'],
    [{ emailVerified: false, privateEmail: false }, ''],
    [{ emailVerified: true, privateEmail: true }, ''],
    [{ emailVerified: false, privateEmail: true }, ''],
  ];
  for (const [flags, kept] of cases) {
    const apple = { signIn: { configured: true, verify: async () => ({ sub: 'apple-sub-1', email: 'a@example.in', ...flags }) } };
    const { h, made } = world({ apple });
    await h['auth.apple']({ body: { identityToken: 't', nonce: `n-${kept}-${flags.emailVerified}-${flags.privateEmail}` }, req: reqFrom('203.0.113.8'), res: {} });
    assert.deepEqual(made, [{ kind: 'apple', subject: 'apple-sub-1', email: kept, name: '' }], JSON.stringify(flags));
  }
  const apple = { signIn: { configured: true, verify: async () => ({ sub: 's2', email: '', emailVerified: false }) } };
  const { h, made } = world({ apple });
  await h['auth.apple']({ body: { identityToken: 't', nonce: 'n-named', name: 'Kavya' }, req: reqFrom('203.0.113.8'), res: {} });
  assert.equal(made[0].name, 'Kavya', 'the name Apple gives on the first sign-in is kept');
});

test('a refresh with no token is refused without looking anything up; with one it rotates', async () => {
  const { h, rotated } = world();
  await assert.rejects(() => h['auth.refresh']({ body: {}, req: reqFrom('203.0.113.9') }), unauthorized);
  assert.deepEqual(rotated, []);
  assert.deepEqual(await h['auth.refresh']({ body: { refreshToken: 'r1' }, req: reqFrom('203.0.113.9') }), { rotated: 'r1' });
});

test('an Apple identity token: keys not answering is "try again", any other refusal is one sign-in refusal, a nonce opens one sign-in', async () => {
  const withVerify = (verify) => ({ apple: { signIn: { verify } }, platform: { rateLimit: memoryLimits() } });
  await assert.rejects(() => verifyApple(withVerify(async () => { throw new IdTokenError('keys_unavailable'); }), { identityToken: 't', nonce: 'n' }), rateLimited);
  await assert.rejects(() => verifyApple(withVerify(async () => { throw new IdTokenError('bad_signature'); }), { identityToken: 't', nonce: 'n' }), unauthorized);
  const boom = new Error('network down');
  await assert.rejects(() => verifyApple(withVerify(async () => { throw boom; }), { identityToken: 't', nonce: 'n' }), (err) => err === boom, 'a fault is not dressed up as a refusal');

  const ctx = withVerify(async () => ({ sub: 's' }));
  assert.deepEqual(await verifyApple(ctx, { identityToken: 't', nonce: 'once' }), { sub: 's' });
  await assert.rejects(() => verifyApple(ctx, { identityToken: 't', nonce: 'once' }), unauthorized, 'a nonce already used');
  assert.deepEqual(await verifyApple(ctx, { identityToken: 't', nonce: 'other' }), { sub: 's' });
});
