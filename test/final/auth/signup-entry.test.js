// SIGNUP-ENTRY (2026-12-14): the way into Bhava from "Start free". A new person reaches the sign-up screen with no extra
// click, a person whose sign-up is held never sees a business page full of errors, and an invite-only sign-up says so
// with a place for the code. Before this, the app host's root answered 404, a held person could reach the dashboard,
// whose every card failed with 403 signup.pending, and an invite-only sign-up showed only "Sign-up is closed".
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { signInPage } from '../../../src/modules/accounts/web.js';
import { screenFor } from '../../../console/src/features/signup/model.js';
import { signupPendingTarget } from '../../../console/src/lib/signup-pending.js';
import { APP_HOST, OWNER, call, codeSignIn, random10, world } from '../../p7/signup-plans/support.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const SIGNUP = '/admin/signup';

let w;
before(async () => { w = await world(); });
after(() => w?.close());

const page = (pathname, cookie) => call(w, pathname, { headers: cookie ? { cookie, accept: 'text/html' } : { accept: 'text/html' } });
const cookieSignIn = async (phone = random10()) => (await codeSignIn(w, { phone, transport: 'cookie' })).cookie;

test('the app host root sends a visitor to sign-in, on to sign-up, and a signed-in seller to the console', async () => {
  await w.setMode('public');
  const visitor = await page('/');
  assert.equal(visitor.status, 303, 'no more 404 at the root');
  assert.equal(visitor.headers.get('location'), `/signin?next=${encodeURIComponent(SIGNUP)}`);

  const owner = await cookieSignIn(OWNER.phone);
  const signedIn = await page('/', owner);
  assert.equal(signedIn.status, 303);
  assert.equal(signedIn.headers.get('location'), '/admin');
});

test('the sign-in page shows Continue with Google only when the seller Google keys are set, and keeps where to go next', () => {
  const withGoogle = signInPage({ google: true, next: SIGNUP });
  assert.match(withGoogle, /Continue with Google/);
  assert.match(withGoogle, new RegExp(`/auth/google/start\\?target=web&amp;next=${encodeURIComponent(SIGNUP).replace(/%/g, '%')}`));
  assert.match(withGoogle, /"\/admin\/signup"/, 'the WhatsApp code way goes to the same place');
  const noGoogle = signInPage({ google: false, next: SIGNUP });
  assert.doesNotMatch(noGoogle, /Continue with Google/);
  for (const bad of ['//evil.example/x', 'https://evil.example', '/admin"><script>', 'javascript:alert(1)']) {
    const shown = signInPage({ google: true, next: bad });
    assert.doesNotMatch(shown, /evil|<script>alert|javascript:/, `next ${bad} is ignored`);
    assert.match(shown, /"\/admin"/, 'and the default is used');
  }
});

test('the sign-in page on the app host passes a safe next on to Google and to the code sign-in', async () => {
  const res = await page(`/signin?next=${encodeURIComponent(SIGNUP)}`);
  assert.equal(res.status, 200);
  assert.match(res.text, /"\/admin\/signup"/);
  const bad = await page('/signin?next=%2F%2Fevil.example');
  assert.doesNotMatch(bad.text, /evil\.example/);
});

test('the demo profile never points seller Google sign-in at the simulator', () => {
  for (const file of ['deploy/bhava/compose.yaml', 'deploy/bhava/compose.demo.yaml', 'deploy/bhava/demo.env']) {
    const text = fs.readFileSync(path.join(repoRoot, file), 'utf8');
    assert.doesNotMatch(text, /GOOGLE_KEYS_BASE_URL|GOOGLE_OAUTH_BASE_URL/, file);
  }
});

test('a held person (sign-up by invite) lands on the sign-up screen, and never on a business page', async () => {
  await w.setMode('invite');
  const cookie = await cookieSignIn();
  for (const where of ['/admin', '/admin/orders', '/admin/settings']) {
    const res = await page(where, cookie);
    assert.equal(res.status, 303, where);
    assert.equal(res.headers.get('location'), SIGNUP, where);
  }
  const signup = await page(SIGNUP, cookie);
  assert.notEqual(signup.status, 303, 'the sign-up screen itself opens');
});

test('a seller with a working business who opens sign-up goes to their console, not a second sign-up', async () => {
  await w.setMode('public');
  const owner = await cookieSignIn(OWNER.phone);
  const res = await page(SIGNUP, owner);
  assert.equal(res.status, 303);
  assert.equal(res.headers.get('location'), '/admin');

  // A brand-new person's empty first business is what sign-up finishes: they stay on the sign-up screen.
  const fresh = await cookieSignIn();
  assert.notEqual((await page(SIGNUP, fresh)).status, 303);
});

test('in the console, any signup.pending refusal goes to the sign-up screen, never to an error card', () => {
  const pending = { status: 403, code: 'forbidden', reason: 'signup.pending' };
  assert.equal(signupPendingTarget(pending, '/admin/orders'), SIGNUP);
  assert.equal(signupPendingTarget(pending, '/admin'), SIGNUP);
  assert.equal(signupPendingTarget(pending, SIGNUP), null, 'no loop on the sign-up screen');
  assert.equal(signupPendingTarget(pending, '/admin/waiting'), null);
  assert.equal(signupPendingTarget({ status: 403, code: 'forbidden', reason: 'role' }, '/admin/orders'), null);
  assert.equal(signupPendingTarget(null, '/admin/orders'), null);
  const client = fs.readFileSync(path.join(repoRoot, 'console/src/lib/api/index.js'), 'utf8');
  assert.match(client, /signupPendingTarget/, 'the console client uses it for every query and change');
});

test('an invite-only sign-up says so and asks for the code; a closed one says it is closed', () => {
  const base = { signedIn: true, open: false, tenantId: null, steps: [] };
  assert.equal(screenFor({ ...base, mode: 'invite' }), 'invite');
  assert.equal(screenFor({ ...base, mode: 'closed' }), 'closed');
  assert.equal(screenFor({ ...base, mode: 'invite', open: true }), 'type', 'a working code opens the form');
  const pageSource = fs.readFileSync(path.join(repoRoot, 'console/src/features/signup/SignupPage.jsx'), 'utf8');
  assert.match(pageSource, /Bhava is invite-only for now/);
  assert.match(pageSource, /label="Invite code"/);
});

test('the website: every Start free button opens the app sign-in, on to sign-up', () => {
  const env = fs.readFileSync(path.join(repoRoot, 'site/deploy/.env.example'), 'utf8');
  assert.match(env, /SIGNUP_URL=\s*\n/, 'the address stays out of git');
  assert.match(env, /\/signin\?next=\/admin\/signup/, 'the example shows the sign-up path');
  const home = fs.readFileSync(path.join(repoRoot, 'site/pages/index.html'), 'utf8');
  const pricing = fs.readFileSync(path.join(repoRoot, 'site/pages/pricing.html'), 'utf8');
  for (const [name, text] of [['home', home], ['pricing', pricing]]) {
    const buttons = text.match(/<a class="btn[^"]*" href="([^"]+)"/g) ?? [];
    assert.ok(buttons.length > 0, name);
    for (const b of buttons) assert.match(b, /href="\{\{ctaHref\}\}"/, `${name}: ${b}`);
  }
  void APP_HOST;
});
