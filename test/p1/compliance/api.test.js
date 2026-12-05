// The seller API's compliance handlers (src/modules/compliance/api.js), called as the router calls them: what an owner is told,
// and who may change what. The routes' access rules are tested with the router in spec-p1; here each handler's own rules.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SLOW_MODE_CONFIRMATIONS, complianceApi } from '../../../src/modules/compliance/api.js';
import { compliance } from '../../../src/modules/compliance/index.js';
import { HOUR, uid, world } from './support.js';

const OWNER = { id: 1, role: 'owner' };
const call = (w, id, req = {}) => w.inBusiness(() => complianceApi({ repos: w.platform, compliance: w.compliance, db: w.db })[id]({ user: OWNER, body: {}, query: {}, params: {}, ...req }));
const status = (w) => call(w, 'compliance.status');
const refusal = (fn, expected) => assert.rejects(fn, (err) => {
  assert.deepEqual(Object.fromEntries(Object.keys(expected).map((k) => [k, err[k]])), expected);
  return true;
});
const audit = (w) => w.inTenant('SELECT actor, action, target, details FROM audit_log WHERE tenant_id = $1 ORDER BY id', [w.tenant.id]);

test('PRD 4.16: "Why no DM?" explains each reason in the seller\'s words', async () => {
  const w = await world();
  const explanations = {
    '': 'This went through normally.',
    optout: 'This person asked not to get automated messages.',
    negative_intent: 'The comment read like a complaint, so no sales link went out. It’s in “Needs a human”.',
    'window.closed': 'It has been more than 24 hours since this person last messaged you.',
    'expired.7d': 'Instagram only allows a reply within 7 days of the comment.',
    'expired.public_reply': 'The public reply waited too long to be useful.',
    'followup.no_response': 'A follow-up only goes after the person has replied.',
    'mention.no_window': 'A mention on its own doesn’t allow a DM.',
    'cap.per_comment': 'This comment already got its one reply.',
    'cap.per_media': 'This person already got a DM for this post.',
    'cap.per_person_24h': 'This person reached the daily limit of DMs.',
    'cap.mention_7d': 'This person already got a DM for a mention this week.',
    'cap.followup': 'This person already got a follow-up for this automation.',
    'cap.welcome_once': 'This person already got the welcome message.',
    'cap.reply_per_message': 'This message already got an automated reply.',
    'cap.dm_replies_24h': 'This person reached the daily limit of automated replies.',
    own_account: 'This was your own comment.',
    own_thread: 'This was a reply under your own comment.',
    unsupported_media: 'Comments on ads and Live aren’t answered.',
    unmapped: 'No automation is set up for this post.',
    no_keyword: 'The comment didn’t have one of the keywords.',
    too_short: 'The comment was too short to act on.',
    test_mode: 'This automation is in Test, and the person isn’t a tester.',
    'automation.draft': 'This automation is still a draft.',
    outside_hours: 'This came in outside the automation’s hours.',
    'comment.deleted': 'The comment was deleted before the reply went out.',
    'comment.edited': 'The comment was edited, so it no longer asks for this.',
    'recipient.unavailable': 'Instagram says this person can’t be messaged.',
    'thread.handoff': 'The person asked for a human, so automation is paused in this chat.',
    'thread.owner_replied': 'You replied yourself, so automation is paused in this chat.',
    'send.unknown_outcome': 'Instagram didn’t confirm this. We won’t resend it, in case it arrived.',
    'send.error': 'Instagram refused this message.',
    'paused.meta_access': 'Meta stopped accepting your business’s connection, so this is waiting. It goes if the connection is fixed within 24 hours.',
    'expired.meta_access': 'Meta didn’t accept your business’s connection for more than 24 hours, so this was dropped.',
    'paused.reconnect': 'Automation was paused when this came in. It’s waiting for you, if it hasn’t expired.',
    'held.dm_limit': 'Automation was paused when this came in. It’s waiting for you, if it hasn’t expired.',
    'rate.throttled': 'Automation was paused when this came in. It’s waiting for you, if it hasn’t expired.',
    'content.too_long': 'The message or its link broke a content rule. Check the automation.',
    'link.not_allowlisted': 'The message or its link broke a content rule. Check the automation.',
    'webhook.duplicate': 'See the reason code for details.',
  };
  for (const [reason, explanation] of Object.entries(explanations)) {
    const commentId = uid('why');
    await w.inBusiness(() => w.compliance.log.record({ channel: 'instagram', kind: 'private_reply', decision: 'skipped', reason, commentId }));
    const answer = await call(w, 'compliance.whyNoDm', { query: { commentId } });
    assert.deepEqual([answer.commentId, answer.outcome, answer.reason, answer.explanation], [commentId, 'skipped', reason, explanation], reason);
    assert.ok(answer.at);
  }
  assert.equal(await call(w, 'compliance.whyNoDm', { query: { commentId: 'never-seen' } }), null);
});

test('PRD 4.12: a new business\'s status: nothing paused, nothing held, no slow mode, and which launch gates still need work', async () => {
  const w = await world();
  const s = await status(w);
  assert.deepEqual(
    { ...s, gates: undefined },
    { paused: false, pausedBy: null, canResume: true, pauseStore: false, globalPause: false, reconnectNeeded: false, breaker: 'closed', slowMode: { active: false, until: null, canOverride: false }, heldJobs: 0, gates: undefined },
  );
  assert.deepEqual(s.gates.map((g) => g.code), ['gate.access_level', 'gate.scope_missing', 'gate.privacy_url', 'gate.deletion_callback']);
});

test('PRD 4.12: each launch gate passes on its own evidence', async () => {
  const w = await world();
  const passed = async () => Object.fromEntries((await status(w)).gates.map((g) => [g.code, g.passed]));
  const both = ['instagram_business_manage_messages', 'instagram_business_manage_comments'];
  assert.deepEqual(await passed(), { 'gate.access_level': false, 'gate.scope_missing': false, 'gate.privacy_url': false, 'gate.deletion_callback': false });
  await w.inTenant('UPDATE ig_accounts SET granted_scopes = $2 WHERE tenant_id = $1', [w.tenant.id, both.slice(0, 1)]);
  assert.equal((await passed())['gate.scope_missing'], false, 'one of the two scopes');
  await w.inTenant('UPDATE ig_accounts SET granted_scopes = $2 WHERE tenant_id = $1', [w.tenant.id, both]);
  assert.equal((await passed())['gate.scope_missing'], true);
  await w.inTenant(`UPDATE ig_accounts SET access_token_enc = '' WHERE tenant_id = $1`, [w.tenant.id]);
  assert.equal((await passed())['gate.scope_missing'], false, 'an account with no token grants nothing');
  await w.inTenant(`UPDATE compliance_settings SET access_level = 'advanced' WHERE tenant_id = $1`, [w.tenant.id]);
  assert.equal((await passed())['gate.access_level'], true);
  await w.inTenant(`UPDATE compliance_settings SET access_level = 'standard', app_role_ok = true WHERE tenant_id = $1`, [w.tenant.id]);
  assert.equal((await passed())['gate.access_level'], true, 'an app role is enough');
  await w.inTenant(`UPDATE compliance_settings SET privacy_url_ok_at = now(), deletion_callback_ok_at = now() WHERE tenant_id = $1`, [w.tenant.id]);
  assert.deepEqual([(await passed())['gate.privacy_url'], (await passed())['gate.deletion_callback']], [true, true]);
});

test('status shows an account to reconnect, the breaker\'s state and how many jobs are held', async () => {
  const w = await world();
  await w.inTenant(`UPDATE ig_accounts SET status = 'reconnect_needed' WHERE tenant_id = $1`, [w.tenant.id]);
  await w.inTenant(`INSERT INTO breakers (tenant_id, channel, state) VALUES ($1, 'instagram', 'open')`, [w.tenant.id]);
  for (const status of ['held', 'held', 'queued']) {
    await w.inTenant(`INSERT INTO outbound_jobs (tenant_id, channel, ig_user_id, kind, purpose, idempotency_key, status, expires_at) VALUES ($1, 'instagram', $2, 'dm', 'trigger', $3, $4, now() + interval '1 hour')`, [w.tenant.id, w.igUserId, uid('k'), status]);
  }
  const s = await status(w);
  assert.deepEqual([s.reconnectNeeded, s.breaker, s.heldJobs], [true, 'open', 2]);
});

test('PRD 4.3: slow mode shows while it lasts, by the engine\'s clock, and only a reach drop can be overridden', async () => {
  const w = await world();
  const until = new Date(w.clock.t + HOUR);
  await w.inBusiness(() => w.compliance.startSlowMode('instagram', w.igUserId, 'reach_drop', until));
  assert.deepEqual((await status(w)).slowMode, { active: true, until, canOverride: true });
  w.clock.advance(HOUR);
  assert.deepEqual((await status(w)).slowMode, { active: false, until: null, canOverride: false }, 'it ends at its time');

  const other = await world();
  await other.inBusiness(() => other.compliance.startSlowMode('instagram', other.igUserId, 'buc_80002', new Date(other.clock.t + HOUR)));
  assert.deepEqual((await status(other)).slowMode, { active: true, until: new Date(other.clock.t + HOUR), canOverride: false });
});

test('PRD 4.3: only the owner overrides slow mode, by typing one of the confirmations, and only one a reach drop started', async () => {
  const w = await world();
  await w.inBusiness(() => w.compliance.startSlowMode('instagram', w.igUserId, 'reach_drop', new Date(w.clock.t + HOUR)));
  await refusal(() => call(w, 'compliance.slowModeOverride', { user: { id: 2, role: 'manager' }, body: { confirmation: 'override' } }), { code: 'forbidden', message: 'Owner only.' });
  await refusal(() => call(w, 'compliance.slowModeOverride', { body: { confirmation: 'yes' } }), { code: 'validation_failed', message: 'Type “override” to confirm.', reason: 'rate.slow_mode' });
  assert.deepEqual(SLOW_MODE_CONFIRMATIONS, ['override', 'override slow mode', 'i understand', 'confirm']);
  const s = await call(w, 'compliance.slowModeOverride', { body: { confirmation: '  Override Slow Mode ' } });
  assert.deepEqual(s.slowMode, { active: false, until: null, canOverride: false });
  assert.deepEqual((await audit(w)).map((a) => [a.actor, a.action, a.target]), [['user:1', 'compliance.slow_mode_override', String(w.tenant.id)]]);

  const throttled = await world();
  await throttled.inBusiness(() => throttled.compliance.startSlowMode('instagram', throttled.igUserId, 'buc_80002', new Date(throttled.clock.t + HOUR)));
  for (const confirmation of ['i understand', 'CONFIRM']) {
    await refusal(() => call(throttled, 'compliance.slowModeOverride', { body: { confirmation } }), { code: 'conflict', message: 'Slow mode can only be overridden when a drop in reach started it.', reason: 'rate.slow_mode' });
  }
  assert.equal((await status(throttled)).slowMode.active, true);
});

test('PRD 4.12: an owner\'s pause can be lifted by the owner; support\'s pause can\'t, and the owner pausing again keeps it support\'s', async () => {
  const w = await world();
  let s = await call(w, 'compliance.pause', { body: { pauseStore: true } });
  assert.deepEqual([s.paused, s.pausedBy, s.canResume, s.pauseStore], [true, 'owner', true, true]);
  s = await call(w, 'compliance.resume');
  assert.deepEqual([s.paused, s.pausedBy, s.pauseStore], [false, null, false]);
  s = await call(w, 'compliance.resume');
  assert.equal(s.paused, false, 'resuming what isn\'t paused changes nothing');
  assert.deepEqual((await audit(w)).map((a) => [a.actor, a.action, a.details]), [['user:1', 'compliance.pause', { pauseStore: true }], ['user:1', 'compliance.resume', {}]]);

  await w.inTenant(`UPDATE compliance_settings SET paused = true, paused_by = 'ops' WHERE tenant_id = $1`, [w.tenant.id]);
  s = await status(w);
  assert.deepEqual([s.paused, s.pausedBy, s.canResume], [true, 'ops', false]);
  await refusal(() => call(w, 'compliance.resume'), { code: 'forbidden', message: 'Paused by support. Contact support.', reason: 'paused.tenant' });
  s = await call(w, 'compliance.pause', { body: { pauseStore: false } });
  assert.deepEqual([s.paused, s.pausedBy, s.canResume], [true, 'ops', false]);
  await refusal(() => call(w, 'compliance.resume'), { code: 'forbidden' });
});

test('PRD 4.7: a cap can only be lowered, each one to at most its default, and the change is audited', async () => {
  const w = await world();
  await refusal(() => call(w, 'compliance.updateSettings', { body: { capOverrides: { 'cap.per_person_24h': 4, 'cap.per_media': 1, 'cap.dm_replies_24h': 11, 'cap.public_reply_media_h': 21, 'cap.public_reply_tenant_h': 61, 'cap.welcome_once': 2 } } }), {
    code: 'validation_failed',
    message: 'A limit can only be lowered.',
    fields: {
      'capOverrides.cap.per_person_24h': 'This limit can only be lowered. The most it can be is 3.',
      'capOverrides.cap.dm_replies_24h': 'This limit can only be lowered. The most it can be is 10.',
      'capOverrides.cap.public_reply_media_h': 'This limit can only be lowered. The most it can be is 20.',
      'capOverrides.cap.public_reply_tenant_h': 'This limit can only be lowered. The most it can be is 60.',
      'capOverrides.cap.welcome_once': 'This limit can only be lowered. The most it can be is 1.',
    },
  });
  for (const cap of ['cap.per_comment', 'cap.per_media', 'cap.mention_7d', 'cap.followup', 'cap.reply_per_message']) {
    await refusal(() => call(w, 'compliance.updateSettings', { body: { capOverrides: { [cap]: 2 } } }), { code: 'validation_failed' });
  }
  const saved = await call(w, 'compliance.updateSettings', { body: { capOverrides: { 'cap.per_person_24h': 3, 'cap.dm_replies_24h': 2 }, disclosureEnabled: true } });
  assert.deepEqual(saved, { dryRun: false, disclosureEnabled: true, utmEnabled: saved.utmEnabled, capOverrides: { 'cap.per_person_24h': 3, 'cap.dm_replies_24h': 2 } });
  assert.deepEqual(await call(w, 'compliance.settings'), saved);
  assert.deepEqual((await audit(w)).map((a) => [a.action, a.details]), [['compliance.settings', { fields: ['capOverrides', 'disclosureEnabled'] }]]);
});

test('PRD 4.6, 4.8: a business adds and removes its own words; a word already there, or a base word, is a conflict', async () => {
  const w = await world();
  const added = await call(w, 'compliance.addWord', { body: { list: 'optout', word: 'Bas Karo' } });
  assert.deepEqual([added.list, added.word], ['optout', 'Bas Karo']);
  await refusal(() => call(w, 'compliance.addWord', { body: { list: 'optout', word: 'bas  karo' } }), { code: 'conflict', message: 'That word is already on the list.' });
  await refusal(() => call(w, 'compliance.addWord', { body: { list: 'optout', word: 'STOP' } }), { code: 'conflict' });
  const lists = await call(w, 'compliance.words', { query: { list: 'optout' } });
  assert.deepEqual(lists.added.map((r) => r.word), ['Bas Karo']);
  assert.ok(lists.base.includes('stop'));
  assert.equal(await call(w, 'compliance.removeWord', { params: { id: added.id } }), undefined);
  await refusal(() => call(w, 'compliance.removeWord', { params: { id: added.id } }), { code: 'not_found' });
  assert.deepEqual((await audit(w)).map((a) => [a.action, a.target]), [['compliance.word_added', 'optout'], ['compliance.word_removed', String(added.id)]]);
});

test('held jobs are listed, and discarding them says how many and is audited', async () => {
  const w = await world();
  await w.inTenant(`INSERT INTO outbound_jobs (tenant_id, channel, ig_user_id, kind, purpose, idempotency_key, status, reason, expires_at) VALUES ($1, 'instagram', $2, 'dm', 'trigger', $3, 'held', 'paused.tenant', now() + interval '1 hour')`, [w.tenant.id, w.igUserId, uid('k')]);
  const page = await call(w, 'compliance.heldJobs', { query: {} });
  assert.deepEqual(page.items.map((j) => [j.kind, j.reason]), [['dm', 'paused.tenant']]);
  assert.deepEqual(await call(w, 'compliance.discardHeld', { body: {} }), { discarded: 1 });
  assert.deepEqual((await audit(w)).map((a) => [a.action, a.target, a.details]), [['compliance.discard_held', '', { discarded: 1 }]]);
  assert.equal((await status(w)).heldJobs, 0);
});

// ---- the module's hooks (src/modules/compliance/index.js) ------------------------------------------------------------

test('PRD 4.12: "pause store" closes the buyer pages of a paused business, and leaves the seller\'s own ways in open', async () => {
  const w = await world();
  let middleware = null;
  compliance.routes({ use: (fn) => { middleware = fn; } }, { compliance: w.compliance, repos: w.platform });
  await w.inBusiness(() => w.platform.settings.update({ store_name: 'Asha <Sarees> & "Co"' }));
  const visit = (method, path) => w.inBusiness(async () => {
    const res = { code: null, kind: null, body: null, status(c) { this.code = c; return this; }, type(t) { this.kind = t; return this; }, send(b) { this.body = b; return this; } };
    let passed = false;
    await middleware({ method, path }, res, () => { passed = true; });
    w.compliance.invalidateSwitches();
    return passed ? 'next' : res;
  });
  assert.equal(await visit('GET', '/r/saree'), 'next', 'not paused');
  await call(w, 'compliance.pause', { body: { pauseStore: false } });
  assert.equal(await visit('GET', '/r/saree'), 'next', 'paused, but the store stays open');
  await call(w, 'compliance.pause', { body: { pauseStore: true } });
  const closed = await visit('GET', '/r/saree');
  assert.deepEqual([closed.code, closed.kind], [503, 'html']);
  assert.match(closed.body, /<h1>Asha &#60;Sarees&#62; &#38; &#34;Co&#34;<\/h1>/);
  assert.match(closed.body, /We’re taking a short break/);
  assert.equal((await visit('GET', '/')).code, 503);
  for (const path of ['/admin', '/admin/orders', '/api/x', '/login', '/logout', '/signup', '/account', '/static/a.css', '/media/x.jpg', '/webhook', '/health', '/healthz', '/readyz', '/metrics', '/oauth/cb', '/meta/deauth', '/tls']) {
    assert.equal(await visit('GET', path), 'next', path);
  }
  assert.equal((await visit('GET', '/administrators')).code, 503, 'only the path itself, not a page that starts with its name');
  assert.equal((await visit('GET', '/shop/admin')).code, 503);
  assert.equal(await visit('POST', '/r/saree'), 'next', 'only page views are closed');
  await call(w, 'compliance.resume');
  assert.equal(await visit('GET', '/r/saree'), 'next');
});

test('PRD 4.13: while activations are frozen nothing new goes live or moves to other posts, and live automations keep their words', async () => {
  const w = await world();
  const ctx = { compliance: w.compliance };
  await w.db.platform.query(`INSERT INTO platform_switches (key, engaged) VALUES ('activations_frozen', true) ON CONFLICT (key) DO UPDATE SET engaged = true`);
  try {
    await refusal(() => compliance.beforeAutomationLaunch({ state: 'draft' }, ctx), {
      code: 'conflict', reason: 'activations.frozen', message: 'New automations can’t go live right now: our team has paused new launches while they check a problem. What is already live keeps running.',
      fields: { state: 'New automations can’t go live right now: our team has paused new launches while they check a problem. What is already live keeps running.' },
    });
    await refusal(() => compliance.beforeAutomationLaunch({ state: 'live' }, ctx, { edit: { reach: true } }), {
      code: 'conflict', reason: 'activations.frozen', message: 'A running automation can’t be moved to other posts or keywords right now: our team has paused new launches while they check a problem. Its messages can still be changed.',
      fields: { triggers: 'A running automation can’t be moved to other posts or keywords right now: our team has paused new launches while they check a problem. Its messages can still be changed.' },
    });
    assert.equal(await compliance.beforeAutomationLaunch({ state: 'live' }, ctx), undefined, 'already live');
    assert.equal(await compliance.beforeAutomationLaunch({ state: 'live' }, ctx, { edit: { reach: false } }), undefined, 'only its words changed');
    assert.equal(await compliance.beforeAutomationLaunch({ state: 'draft' }, {}), undefined, 'no engine in this process');
  } finally {
    await w.db.platform.query(`UPDATE platform_switches SET engaged = false WHERE key = 'activations_frozen'`);
  }
  assert.equal(await compliance.beforeAutomationLaunch({ state: 'draft' }, ctx), undefined, 'unfrozen');
});

test('PRD 4.3: every call to Meta made inside a business reports its usage header and an 80002 to that account', async () => {
  const w = await world();
  const ctx = { compliance: w.compliance };
  const rate = async () => (await w.inTenant('SELECT usage_percent, other_paused_until FROM account_rate_state WHERE tenant_id = $1', [w.tenant.id]))[0] ?? null;
  const usage = { percent: 77, regainMinutes: 0 };
  assert.equal(compliance.onMetaCall({ channel: 'instagram', accountId: w.igUserId, usage }, ctx), undefined, 'outside a business there is nothing to report to');
  await w.inBusiness(() => compliance.onMetaCall({ channel: 'instagram', accountId: w.igUserId, usage }, {}));
  await w.inBusiness(() => compliance.onMetaCall({ accountId: w.igUserId, usage }, ctx));
  await w.inBusiness(() => compliance.onMetaCall({ channel: 'instagram', usage }, ctx));
  await w.inBusiness(() => compliance.onMetaCall({ channel: 'instagram', accountId: w.igUserId, kind: 'ok' }, ctx));
  assert.equal(await rate(), null, 'nothing reported');
  await w.inBusiness(() => compliance.onMetaCall({ channel: 'instagram', accountId: w.igUserId, usage }, ctx));
  assert.equal((await rate()).usage_percent, 77);
  await w.inBusiness(() => compliance.onMetaCall({ channel: 'instagram', accountId: w.igUserId, kind: 'buc_throttled' }, ctx));
  assert.equal(+new Date((await rate()).other_paused_until), w.clock.t + 60 * 60_000, 'an 80002 with no header pauses reads for an hour');
});
