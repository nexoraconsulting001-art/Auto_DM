// What the worker does with what intake stored: PRD 4.4, 4.6, 4.8, 6.3, 6.4, and the hand-off to the module that answers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DAY, HOUR, MINUTE, automation, comment, inMessage, privateReply, uid, world } from './support.js';

const deliver = async (w, body) => {
  await w.compliance.storeDelivery(body);
  return w.compliance.drainInbound();
};
const comments = async (w, ...fields) => deliver(w, w.delivery(...fields.map((f) => comment(f))));
const eventsOf = (w) => w.events().then((rows) => rows.map((r) => [r.decision, r.reason]));
const mapped = (w, media = 'M1') => automation(w, { keywords: ['link', 'price'], media });

/** Records what would be handed to the module that answers, and says "mine". */
const consumer = (w, answer = true) => {
  const seen = [];
  w.compliance.onInbound(async (event) => {
    seen.push(event);
    return answer;
  });
  return seen;
};

test('the business\'s own comment gets nothing', async () => {
  const w = await world();
  const seen = consumer(w);
  await comments(w, { from: w.igUserId });
  assert.deepEqual(await eventsOf(w), [['skipped', 'own_account']]);
  assert.deepEqual(seen, []);
});

test('own_account also knows the account\'s app-scoped id', async () => {
  const w = await world();
  const seen = consumer(w);
  await w.inTenant(`UPDATE ig_accounts SET app_scoped_id = 'APP-ID' WHERE tenant_id = $1`, [w.tenant.id]);
  await comments(w, { from: 'APP-ID' });
  assert.deepEqual(await eventsOf(w), [['skipped', 'own_account']]);
  assert.deepEqual(seen, []);
});

test('C-17: a reply under the business\'s own comment is own_thread', async () => {
  const w = await world();
  const seen = consumer(w);
  const parent = uid('own');
  await comments(w, { id: parent, from: w.igUserId, text: 'New stock!' });
  await comments(w, { from: 'person', parent, text: 'price' });
  assert.deepEqual(await eventsOf(w), [['skipped', 'own_account'], ['skipped', 'own_thread']]);
  assert.deepEqual(seen, []);
});

test('a reply under someone else\'s comment is an ordinary comment', async () => {
  const w = await world();
  const seen = consumer(w);
  const parent = uid('theirs');
  await comments(w, { id: parent, from: 'someone', text: 'nice' });
  seen.length = 0;
  await comments(w, { from: 'person', parent, text: 'price' });
  assert.equal(seen.length, 1);
});

test('A-05, A-06: comments on ads and Live are skipped', async () => {
  const w = await world();
  const seen = consumer(w);
  await comments(w, { type: 'AD' }, { type: 'LIVE' });
  await deliver(w, w.delivery({ field: 'live_comments', value: { id: uid('c'), text: 'LINK', from: { id: 'p' }, media: { id: 'M' } } }));
  assert.deepEqual(await eventsOf(w), [['skipped', 'unsupported_media'], ['skipped', 'unsupported_media'], ['skipped', 'unsupported_media']]);
  assert.deepEqual(seen, []);
});

test('C-23: STOP as a comment blocklists the person and sends nothing at all', async () => {
  const w = await world();
  await w.inBusiness(() => w.compliance.enqueue(privateReply(w)));
  await comments(w, { text: 'STOP' });
  await w.turn();
  assert.deepEqual((await w.jobs()).map((j) => [j.status, j.reason]), [['cancelled', 'cancelled.optout']]);
  assert.equal(w.ig.calls.length, 0);
  const subject = await w.hash('person');
  assert.equal(await w.inBusiness(() => w.platform.compliance.isOptedOut('instagram', subject)), true);
});

test('C-22: STOP as a DM blocklists at once, cancels what was waiting and confirms once', async () => {
  const w = await world();
  await w.messaged('person');
  await w.inBusiness(() => w.compliance.enqueue(privateReply(w)));
  await deliver(w, inMessage(w, { text: 'STOP' }));
  const jobs = await w.jobs();
  assert.deepEqual(jobs.map((j) => [j.kind, j.status, j.reason]), [['private_reply', 'cancelled', 'cancelled.optout'], ['dm', 'queued', '']]);
  await w.turn();
  assert.equal(w.ig.calls.length, 1);
  assert.equal(w.ig.calls[0].kind, 'message');
  assert.doesNotMatch(w.ig.calls[0].args[1].text, /bhava/i);
  const subject = await w.hash('person');
  assert.equal(await w.inBusiness(() => w.platform.compliance.isOptedOut('instagram', subject)), true);
});

test('a second STOP gets no second confirmation', async () => {
  const w = await world();
  await deliver(w, inMessage(w, { text: 'STOP' }));
  await deliver(w, inMessage(w, { text: 'stop' }));
  assert.equal((await w.jobs()).length, 1);
});

test('the confirmation is the seller\'s own words when it has set them', async () => {
  const w = await world();
  const [template] = await w.inTenant(`INSERT INTO message_templates (tenant_id, role) VALUES ($1, 'optout_confirm') RETURNING id`, [w.tenant.id]);
  await w.inTenant(`INSERT INTO template_variants (tenant_id, template_id, label, body) VALUES ($1, $2, 'A', 'Ab nahi bhejenge')`, [w.tenant.id, template.id]);
  await deliver(w, inMessage(w, { text: 'STOP' }));
  assert.equal((await w.jobs())[0].payload.message.text, 'Ab nahi bhejenge');
});

test('a word the business added opts out too', async () => {
  const w = await world();
  await w.inBusiness(() => w.platform.compliance.addWord('optout', 'Bas Karo'));
  await deliver(w, inMessage(w, { text: 'bas  karo' }));
  const subject = await w.hash('person');
  assert.equal(await w.inBusiness(() => w.platform.compliance.isOptedOut('instagram', subject)), true);
});

test('START lifts the opt-out, and nothing else', async () => {
  const w = await world();
  const seen = consumer(w);
  await deliver(w, inMessage(w, { text: 'STOP' }));
  await deliver(w, inMessage(w, { text: 'START' }));
  const subject = await w.hash('person');
  assert.equal(await w.inBusiness(() => w.platform.compliance.isOptedOut('instagram', subject)), false);
  assert.deepEqual(seen, [], 'neither word reaches an automation');
});

test('FB-05: a STOP on one channel doesn\'t touch the other', async () => {
  const w = await world();
  await deliver(w, inMessage(w, { text: 'STOP' }));
  const subject = await w.hash('person');
  assert.equal(await w.inBusiness(() => w.platform.compliance.isOptedOut('facebook', subject)), false);
});

test('C-28: a complaint with the keyword in it gets no DM and is listed for a person', async () => {
  const w = await world();
  const seen = consumer(w);
  await mapped(w);
  await comments(w, { text: 'LINK? ordered last week, not received, fraud' });
  assert.deepEqual(await eventsOf(w), [['skipped', 'negative_intent']]);
  assert.deepEqual(seen, []);
  const [item] = await w.needsHuman();
  assert.deepEqual([item.kind, item.reason, item.username], ['negative_comment', 'negative_intent', 'asha']);
  assert.match(item.text, /fraud/);
});

test('C-29: Hinglish counts', async () => {
  const w = await world();
  consumer(w);
  await mapped(w);
  await comments(w, { text: 'price batao, ye fake hai kya' });
  assert.deepEqual(await eventsOf(w), [['skipped', 'negative_intent']]);
});

test('C-30: an owner\'s word applies from then on', async () => {
  const w = await world();
  const seen = consumer(w);
  await mapped(w);
  await comments(w, { text: 'LINK ye kharab hai' });
  assert.equal(seen.length, 1, 'not on the list yet');
  await w.inBusiness(() => w.platform.compliance.addWord('negative', 'kharab'));
  await comments(w, { text: 'LINK ye kharab hai' });
  assert.equal(seen.length, 1);
  assert.deepEqual((await eventsOf(w)).at(-1), ['skipped', 'negative_intent']);
});

test('a complaint on a post with no automation is nobody\'s to answer', async () => {
  const w = await world();
  consumer(w, false);
  await comments(w, { media: 'UNMAPPED', text: 'fraud' });
  assert.deepEqual(await w.needsHuman(), []);
});

test('C-15: a comment deleted while its job waits cancels it, with no call', async () => {
  const w = await world();
  const commentId = uid('c');
  await w.inBusiness(() => w.compliance.enqueue(privateReply(w, { commentId, mediaId: 'M1' })));
  await comments(w, { id: commentId, verb: 'remove' });
  await w.turn();
  assert.deepEqual((await w.jobs()).map((j) => [j.status, j.reason]), [['cancelled', 'comment.deleted']]);
  assert.equal(w.ig.calls.length, 0);
});

test('C-16: a comment edited to drop the keyword cancels its job', async () => {
  const w = await world();
  const auto = await automation(w, { keywords: ['link'] });
  const commentId = uid('c');
  await w.inBusiness(() => w.compliance.enqueue(privateReply(w, { commentId, automationId: auto, mediaId: 'M1' })));
  await comments(w, { id: commentId, verb: 'edited', text: 'nice reel' });
  await w.turn();
  assert.deepEqual((await w.jobs()).map((j) => [j.status, j.reason]), [['cancelled', 'comment.edited']]);
  assert.equal(w.ig.calls.length, 0);
});

test('a comment edited but still asking keeps its job', async () => {
  const w = await world();
  const auto = await automation(w, { keywords: ['link'] });
  const commentId = uid('c');
  await w.inBusiness(() => w.compliance.enqueue(privateReply(w, { commentId, automationId: auto })));
  await comments(w, { id: commentId, verb: 'edited', text: 'link please' });
  assert.equal((await w.jobs())[0].status, 'queued');
});

test('a comment edited to add a complaint cancels its job, even in any-comment mode', async () => {
  const w = await world();
  const auto = await automation(w, { matchMode: 'any' });
  const commentId = uid('c');
  await w.inBusiness(() => w.compliance.enqueue(privateReply(w, { commentId, automationId: auto })));
  await comments(w, { id: commentId, verb: 'edited', text: 'this is a scam' });
  assert.deepEqual((await w.jobs()).map((j) => j.reason), ['comment.edited']);
});

test('A-22: our own message coming back as an echo is ignored', async () => {
  const w = await world();
  const seen = consumer(w);
  await w.messaged('person');
  await w.inBusiness(() => w.compliance.send({ kind: 'dm', accountId: w.igUserId, recipientId: 'person', personId: 'person', idempotencyKey: uid(), expiresAt: new Date(w.clock.t + HOUR), message: { text: 'hi' } }));
  const [job] = await w.jobs();
  await deliver(w, { object: 'instagram', entry: [{ id: w.igUserId, messaging: [{ sender: { id: w.igUserId }, recipient: { id: 'person' }, timestamp: w.clock.t, message: { mid: job.message_id, is_echo: true, text: 'hi' } }] }] });
  const subject = await w.hash('person');
  const [thread] = await w.inTenant('SELECT automation_paused_until, pause_reason FROM inbox_threads WHERE tenant_id = $1 AND subject_hash = $2', [w.tenant.id, subject]);
  assert.deepEqual([thread.automation_paused_until, thread.pause_reason], [null, '']);
  assert.deepEqual(seen, []);
});

const echoFrom = (w, mid, text = 'hello there') => ({ object: 'instagram', entry: [{ id: w.igUserId, messaging: [{ sender: { id: w.igUserId }, recipient: { id: 'person' }, timestamp: w.clock.t, message: { mid, is_echo: true, text } }] }] });

test('A-23: the owner typing in the Instagram app pauses the thread for 12 hours', async () => {
  const w = await world();
  await w.messaged('person');
  await deliver(w, echoFrom(w, uid('owner')));
  const subject = await w.hash('person');
  const [thread] = await w.inTenant('SELECT automation_paused_until, pause_reason FROM inbox_threads WHERE tenant_id = $1 AND subject_hash = $2', [w.tenant.id, subject]);
  assert.equal(+new Date(thread.automation_paused_until), w.clock.t + 12 * HOUR);
  assert.equal(thread.pause_reason, 'thread.owner_replied');
  assert.deepEqual(await eventsOf(w), [['held', 'thread.owner_replied']]);
});

test('an echo that arrives while our send is still in flight waits for the receipt, instead of pausing the thread', async () => {
  const w = await world();
  await w.messaged('person');
  await w.inBusiness(() => w.compliance.enqueue({ kind: 'dm', accountId: w.igUserId, recipientId: 'person', personId: 'person', idempotencyKey: uid(), expiresAt: new Date(w.clock.t + HOUR), message: { text: 'hi' } }));
  await w.inTenant(`UPDATE outbound_jobs SET status = 'sending', lease_until = $2::timestamptz WHERE tenant_id = $1`, [w.tenant.id, new Date(w.clock.t + 60_000)]);
  await deliver(w, echoFrom(w, 'm_in_flight'));
  const [event] = await w.inTenant(`SELECT status, lease_until FROM inbound_events WHERE tenant_id = $1 AND object_id = 'm_in_flight'`, [w.tenant.id]);
  assert.equal(event.status, 'stored');
  await w.inTenant(`UPDATE outbound_jobs SET status = 'sent', message_id = 'm_in_flight' WHERE tenant_id = $1`, [w.tenant.id]);
  w.clock.advance(4000);
  await w.compliance.drainInbound();
  const subject = await w.hash('person');
  const [thread] = await w.inTenant('SELECT pause_reason FROM inbox_threads WHERE tenant_id = $1 AND subject_hash = $2', [w.tenant.id, subject]);
  assert.equal(thread.pause_reason, '');
});

test('A-24, A-38: "human" pauses the thread for 24 hours and asks for a person', async () => {
  const w = await world();
  const seen = consumer(w);
  await deliver(w, inMessage(w, { text: 'can I talk to a human' }));
  const subject = await w.hash('person');
  const [thread] = await w.inTenant('SELECT automation_paused_until, pause_reason, status FROM inbox_threads WHERE tenant_id = $1 AND subject_hash = $2', [w.tenant.id, subject]);
  assert.deepEqual([+new Date(thread.automation_paused_until), thread.pause_reason, thread.status], [w.clock.t + 24 * HOUR, 'thread.handoff', 'needs_human']);
  assert.deepEqual((await w.needsHuman()).map((i) => i.kind), ['handoff']);
  assert.deepEqual((await w.alerts()).map((a) => a.kind), ['thread.handoff']);
  assert.deepEqual(seen, []);
});

test('a handoff cancels a pending follow-up', async () => {
  const w = await world();
  await w.messaged('person');
  await w.inBusiness(() => w.compliance.enqueue({ kind: 'dm', purpose: 'followup', accountId: w.igUserId, recipientId: 'person', personId: 'person', idempotencyKey: uid(), expiresAt: new Date(w.clock.t + HOUR), message: { text: 'hi' } }));
  await deliver(w, inMessage(w, { text: 'human' }));
  assert.deepEqual((await w.jobs()).map((j) => [j.status, j.reason]), [['cancelled', 'thread.handoff']]);
});

test('a DM opens the window, and goes in the inbox', async () => {
  const w = await world();
  const seen = consumer(w);
  await deliver(w, inMessage(w, { text: 'price?', mid: 'mid-1' }));
  const subject = await w.hash('person');
  const [thread] = await w.inTenant('SELECT id, last_user_message_at, last_message, recipient_id FROM inbox_threads WHERE tenant_id = $1 AND subject_hash = $2', [w.tenant.id, subject]);
  assert.equal(+new Date(thread.last_user_message_at), w.clock.t);
  assert.deepEqual([thread.last_message, thread.recipient_id], ['price?', 'person']);
  const [message] = await w.inTenant('SELECT direction, author, text, mid FROM inbox_messages WHERE tenant_id = $1 AND thread_id = $2', [w.tenant.id, thread.id]);
  assert.deepEqual(message, { direction: 'in', author: 'person', text: 'price?', mid: 'mid-1' });
  assert.deepEqual([seen[0].type, seen[0].text, seen[0].personId, seen[0].subject, seen[0].mid, seen[0].threadId], ['dm', 'price?', 'person', subject, 'mid-1', thread.id]);
});

test('a timestamp from the future can\'t hold a window open', async () => {
  const w = await world();
  await deliver(w, inMessage(w, { at: w.clock.t + 10 * DAY }));
  const subject = await w.hash('person');
  const [thread] = await w.inTenant('SELECT last_user_message_at FROM inbox_threads WHERE tenant_id = $1 AND subject_hash = $2', [w.tenant.id, subject]);
  assert.equal(+new Date(thread.last_user_message_at), w.clock.t);
});

test('A-13: a story reply opens the window', async () => {
  const w = await world();
  const seen = consumer(w);
  await deliver(w, inMessage(w, { text: 'link', reply_to: { story: { id: 'S1', url: 'https://x.test/s.jpg' } } }));
  const subject = await w.hash('person');
  const [thread] = await w.inTenant('SELECT last_user_message_at FROM inbox_threads WHERE tenant_id = $1 AND subject_hash = $2', [w.tenant.id, subject]);
  assert.ok(thread.last_user_message_at);
  assert.deepEqual([seen[0].type, seen[0].storyId, seen[0].mediaId], ['story_reply', 'S1', 'S1']);
});

test('a story mention is in the inbox but does not open the window, and the media is only a reference', async () => {
  const w = await world();
  const seen = consumer(w);
  await deliver(w, inMessage(w, { text: undefined, attachments: [{ type: 'story_mention', payload: { url: 'https://x.test/m.jpg' } }] }));
  const subject = await w.hash('person');
  const [thread] = await w.inTenant('SELECT id, last_user_message_at FROM inbox_threads WHERE tenant_id = $1 AND subject_hash = $2', [w.tenant.id, subject]);
  assert.equal(thread.last_user_message_at, null);
  const [message] = await w.inTenant('SELECT kind, media_ref FROM inbox_messages WHERE tenant_id = $1 AND thread_id = $2', [w.tenant.id, thread.id]);
  assert.deepEqual(message, { kind: 'story_mention', media_ref: 'https://x.test/m.jpg' });
  assert.equal(seen[0].type, 'story_mention');
});

test('a postback tap opens the window and reaches the module', async () => {
  const w = await world();
  const seen = consumer(w);
  await deliver(w, { object: 'instagram', entry: [{ id: w.igUserId, messaging: [{ sender: { id: 'person' }, recipient: { id: w.igUserId }, timestamp: w.clock.t, postback: { mid: 'pb-1', title: 'Send me the link', payload: 'P1' } }] }] });
  const subject = await w.hash('person');
  const [thread] = await w.inTenant('SELECT last_user_message_at FROM inbox_threads WHERE tenant_id = $1 AND subject_hash = $2', [w.tenant.id, subject]);
  assert.ok(thread.last_user_message_at);
  assert.deepEqual([seen[0].type, seen[0].payload, seen[0].mid], ['postback', 'P1', 'pb-1']);
});

test('a button title that happens to say STOP is not an opt-out', async () => {
  const w = await world();
  await deliver(w, { object: 'instagram', entry: [{ id: w.igUserId, messaging: [{ sender: { id: 'person' }, recipient: { id: w.igUserId }, timestamp: w.clock.t, postback: { mid: uid('pb'), title: 'stop', payload: 'P' } }] }] });
  const subject = await w.hash('person');
  assert.equal(await w.inBusiness(() => w.platform.compliance.isOptedOut('instagram', subject)), false);
});

test('a comment reaches the module with what it needs to act', async () => {
  const w = await world();
  const seen = consumer(w);
  const id = uid('c');
  await deliver(w, w.delivery({ field: 'comments', value: { id, text: 'LINK', timestamp: new Date(w.clock.t - HOUR).toISOString(), from: { id: 'person', username: 'asha' }, media: { id: 'M1', media_product_type: 'REELS' } } }));
  const [event] = seen;
  assert.deepEqual([event.type, event.commentId, event.mediaId, event.mediaType, event.personId, event.username, event.text, event.tooShort], ['comment', id, 'M1', 'REELS', 'person', 'asha', 'LINK', false]);
  assert.equal(+event.expiresAt, w.clock.t - HOUR + 7 * DAY - HOUR);
});

test('a comment with no timestamp expires early enough for Meta\'s retries', async () => {
  const w = await world();
  const seen = consumer(w);
  await comments(w, {});
  assert.equal(+seen[0].expiresAt, w.clock.t + 7 * DAY - HOUR - 36 * HOUR);
});

test('an emoji-only comment is passed on marked too short, for the module to decide', async () => {
  const w = await world();
  const seen = consumer(w);
  await comments(w, { text: '🔥🔥' });
  assert.equal(seen[0].tooShort, true);
});

test('Facebook comments arrive as the same event', async () => {
  const w = await world();
  const seen = consumer(w);
  await w.inTenant(`INSERT INTO fb_pages (page_id, tenant_id, access_token_enc) VALUES ('PAGE-X-${w.tenant.id}', $1, 'x')`, [w.tenant.id]);
  await deliver(w, { object: 'page', entry: [{ id: `PAGE-X-${w.tenant.id}`, changes: [{ field: 'feed', value: { item: 'comment', verb: 'add', comment_id: 'fc-1', post_id: 'P-1', parent_id: 'P-1', from: { id: 'person', name: 'Asha' }, message: 'LINK', created_time: Math.floor(w.clock.t / 1000) } }] }] });
  assert.deepEqual([seen[0].channel, seen[0].type, seen[0].commentId, seen[0].mediaId, seen[0].parentId], ['facebook', 'comment', 'fc-1', 'P-1', '']);
  assert.equal(+seen[0].expiresAt, Math.floor(w.clock.t / 1000) * 1000 + 7 * DAY - HOUR);
});

test('a module that fails is tried again, and given up on after 5 tries', async () => {
  const w = await world();
  let tries = 0;
  w.compliance.onInbound(async () => {
    tries++;
    throw new Error('boom');
  });
  await comments(w, {});
  for (let i = 0; i < 6; i++) {
    w.clock.advance(MINUTE);
    await w.compliance.drainInbound();
  }
  assert.equal(tries, 5);
  const [row] = await w.inTenant('SELECT status, attempts FROM inbound_events WHERE tenant_id = $1', [w.tenant.id]);
  assert.deepEqual([row.status, row.attempts], ['failed', 5]);
});

test('an event whose worker died goes back to be handled again', async () => {
  const w = await world();
  await w.compliance.storeDelivery(w.delivery(comment({})));
  await w.inTenant(`UPDATE inbound_events SET status = 'processing', lease_until = $2::timestamptz WHERE tenant_id = $1`, [w.tenant.id, new Date(w.clock.t + 60_000)]);
  const seen = consumer(w);
  await w.compliance.recoverInbound();
  await w.compliance.drainInbound();
  assert.equal(seen.length, 0, 'its lease has not run out');
  w.clock.advance(61_000);
  await w.compliance.recoverInbound();
  await w.compliance.drainInbound();
  assert.equal(seen.length, 1);
});

test('no person\'s name or words reach the compliance log', async () => {
  const w = await world();
  await mapped(w);
  await comments(w, { text: 'this is a fraud, SECRET-TEXT' }, { text: 'STOP' });
  await deliver(w, inMessage(w, { text: 'SECRET-TEXT human' }));
  assert.doesNotMatch(JSON.stringify(await w.events()), /SECRET-TEXT|asha/);
});

// ---- round 22: what the worker does at the edges of each rule ------------------------------------------------------------

const threadOf = async (w, person = 'person') => {
  const subject = await w.hash(person);
  const [thread] = await w.inTenant('SELECT * FROM inbox_threads WHERE tenant_id = $1 AND subject_hash = $2', [w.tenant.id, subject]);
  return thread;
};
const optedOut = async (w, person = 'person') => w.inBusiness(async () => w.platform.compliance.isOptedOut('instagram', await w.hash(person)));
const messaging = (w, event) => ({ object: 'instagram', entry: [{ id: w.igUserId, time: w.clock.t, messaging: [{ sender: { id: 'person' }, recipient: { id: w.igUserId }, timestamp: w.clock.t, ...event }] }] });

/** Stands in for meta.client: what Meta says about a comment or a person, and every read asked of it. */
function scriptedMeta({ comments = {}, people = {} } = {}) {
  const reads = [];
  return {
    reads,
    client: {
      forAccount: (account) => ({
        async getComment(id) {
          reads.push(['comment', id, account.token]);
          const answer = comments[id];
          if (answer instanceof Error) throw answer;
          return answer ?? null;
        },
        async getPerson(id) {
          reads.push(['person', id, account.token]);
          return people[id] ?? null;
        },
      }),
    },
  };
}

test('a DM that comes from the business\'s own account is not a person writing: no thread, nothing passed on', async () => {
  const w = await world();
  const seen = consumer(w);
  await deliver(w, inMessage(w, { from: w.igUserId, text: 'STOP' }));
  assert.equal(await threadOf(w, w.igUserId), undefined);
  assert.equal(await optedOut(w, w.igUserId), false);
  assert.deepEqual(seen, []);
});

test('C-22: STOP sent as a story reply opts out, and is confirmed', async () => {
  const w = await world();
  const seen = consumer(w);
  await deliver(w, inMessage(w, { text: 'stop', reply_to: { story: { id: 'S9' } } }));
  assert.equal(await optedOut(w), true);
  assert.deepEqual((await w.jobs()).map((j) => [j.purpose, j.status]), [['optout_confirm', 'queued']]);
  assert.deepEqual(seen, []);
});

test('C-22: START as a story reply lifts the opt-out and is logged as lifted; START from someone never opted out logs nothing', async () => {
  const w = await world();
  await deliver(w, inMessage(w, { text: 'START' }));
  assert.deepEqual(await eventsOf(w), []);
  await deliver(w, inMessage(w, { text: 'STOP' }));
  await deliver(w, inMessage(w, { text: 'start', reply_to: { story: { id: 'S9' } } }));
  assert.equal(await optedOut(w), false);
  const lifted = (await w.events()).filter((e) => e.kind === 'optin');
  assert.deepEqual(lifted.map((e) => [e.decision, e.reason, e.details.lifted]), [['cancelled', 'optout', true]]);
});

test('C-27: a paused thread is passed on as paused until the exact moment the pause ends', async () => {
  const w = await world();
  const seen = consumer(w);
  await deliver(w, inMessage(w, { text: 'hello' }));
  assert.equal(seen.at(-1).threadPaused, '', 'never paused');
  await deliver(w, echoFrom(w, uid('owner')));
  w.clock.advance(12 * HOUR - 1);
  await deliver(w, inMessage(w, { text: 'price?' }));
  assert.equal(seen.at(-1).threadPaused, 'thread.owner_replied', 'a millisecond before the end');
  w.clock.advance(1);
  await deliver(w, inMessage(w, { text: 'price?' }));
  assert.equal(seen.at(-1).threadPaused, '', 'at the end');
  w.clock.advance(HOUR);
  await deliver(w, inMessage(w, { text: 'price?' }));
  assert.equal(seen.at(-1).threadPaused, '', 'after the end');
});

test('A-22: an echo stamped with our own app is never the owner typing, however late; another app\'s echo is', async () => {
  const w = await world({ config: { igAppId: 777 } });
  await w.messaged('person');
  const echo = (mid, appId) => ({ object: 'instagram', entry: [{ id: w.igUserId, messaging: [{ sender: { id: w.igUserId }, recipient: { id: 'person' }, timestamp: w.clock.t, message: { mid, is_echo: true, text: 'hi', app_id: appId } }] }] });
  await deliver(w, echo(uid('ours'), '777'));
  assert.equal((await threadOf(w)).pause_reason, '');
  await deliver(w, echo(uid('ours'), 777));
  assert.equal((await threadOf(w)).pause_reason, '');
  await deliver(w, echo(uid('other'), 'ANOTHER-APP'));
  assert.equal((await threadOf(w)).pause_reason, 'thread.owner_replied');
});

test('A-22: a send of ours with no receipt id explains an echo for a minute, and no longer', async () => {
  for (const [ago, paused] of [[30_000, ''], [MINUTE - 1, ''], [2 * MINUTE, 'thread.owner_replied']]) {
    const w = await world();
    await w.messaged('person');
    await w.inBusiness(() => w.compliance.enqueue({ kind: 'dm', accountId: w.igUserId, recipientId: 'person', personId: 'person', idempotencyKey: uid(), expiresAt: new Date(w.clock.t + HOUR), message: { text: 'hi' } }));
    await w.inTenant(`UPDATE outbound_jobs SET status = 'sent', message_id = NULL, updated_at = $2::timestamptz WHERE tenant_id = $1`, [w.tenant.id, new Date(w.clock.t - ago)]);
    await deliver(w, echoFrom(w, uid('no-id')));
    assert.equal((await threadOf(w)).pause_reason, paused, `${ago} ms ago`);
  }
});

test('an echo waits for an in-flight send at most 5 tries, then counts as the owner typing', async () => {
  const w = await world();
  await w.messaged('person');
  await w.inBusiness(() => w.compliance.enqueue({ kind: 'dm', accountId: w.igUserId, recipientId: 'person', personId: 'person', idempotencyKey: uid(), expiresAt: new Date(w.clock.t + HOUR), message: { text: 'hi' } }));
  await w.inTenant(`UPDATE outbound_jobs SET status = 'sending', lease_until = $2::timestamptz WHERE tenant_id = $1`, [w.tenant.id, new Date(w.clock.t + HOUR)]);
  await deliver(w, echoFrom(w, 'm_stuck'));
  for (let i = 2; i <= 4; i++) {
    w.clock.advance(4000);
    await w.compliance.drainInbound();
  }
  assert.equal((await threadOf(w)).pause_reason, '', 'still waiting after 4 tries');
  w.clock.advance(4000);
  await w.compliance.drainInbound();
  assert.equal((await threadOf(w)).pause_reason, 'thread.owner_replied', 'the 5th try gives up waiting');
  const [event] = await w.inTenant(`SELECT status, attempts FROM inbound_events WHERE tenant_id = $1 AND object_id = 'm_stuck'`, [w.tenant.id]);
  assert.deepEqual([event.status, event.attempts], ['done', 5]);
});

test('a long DM is kept in the inbox cut to 2,000 characters', async () => {
  const w = await world();
  await deliver(w, inMessage(w, { text: 'a'.repeat(2500), mid: 'long-1' }));
  const thread = await threadOf(w);
  assert.equal(thread.last_message.length, 2000);
  const [message] = await w.inTenant('SELECT text FROM inbox_messages WHERE tenant_id = $1 AND thread_id = $2', [w.tenant.id, thread.id]);
  assert.equal(message.text.length, 2000);
});

test('a DM with text and an attachment is a DM; an attachment alone is an attachment with its media reference', async () => {
  const w = await world();
  const seen = consumer(w);
  await deliver(w, inMessage(w, { text: 'is this in stock?', attachments: [{ type: 'share', payload: { url: 'https://x.test/p.jpg' } }] }));
  await deliver(w, messaging(w, { message: { mid: uid('m'), attachments: [{ type: 'image', payload: { url: 'https://x.test/i.jpg' } }] } }));
  await deliver(w, messaging(w, { message: { mid: uid('m'), attachments: [{ type: 'image' }] } }));
  assert.deepEqual(seen.map((e) => [e.type, e.text, e.mediaRef ?? null]), [['dm', 'is this in stock?', null], ['attachment', '', 'https://x.test/i.jpg'], ['attachment', '', '']]);
});

test('a quick-reply tap reaches the module with its payload; a plain DM has none', async () => {
  const w = await world();
  const seen = consumer(w);
  await deliver(w, inMessage(w, { text: 'Size M', quick_reply: { payload: 'SIZE_M' } }));
  await deliver(w, inMessage(w, { text: 'hello' }));
  assert.deepEqual(seen.map((e) => e.quickReply), ['SIZE_M', '']);
});

test('a postback with no mid or title still reaches the module, once per tap', async () => {
  const w = await world();
  const seen = consumer(w);
  const tap = messaging(w, { postback: { payload: 'P1' } });
  await deliver(w, tap);
  await deliver(w, tap);
  assert.equal(seen.length, 1);
  assert.deepEqual([seen[0].type, seen[0].text, seen[0].payload], ['postback', '', 'P1']);
  assert.match(seen[0].mid, /^person:/);
});

test('a read receipt reaches the module as seen, with the person\'s subject, and opens no window', async () => {
  const w = await world();
  const seen = consumer(w);
  await deliver(w, messaging(w, { read: { mid: 'm-read-1' } }));
  await deliver(w, messaging(w, { read: { watermark: 1234 } }));
  const subject = await w.hash('person');
  assert.deepEqual(seen.map((e) => [e.type, e.mid, e.watermark, e.subject, e.personId]), [['seen', 'm-read-1', null, subject, 'person'], ['seen', '', 1234, subject, 'person']]);
  assert.equal(await threadOf(w), undefined);
});

test('a mention of the business in a post reaches the module; one with no ids is malformed', async () => {
  const w = await world();
  const seen = consumer(w);
  await deliver(w, w.delivery({ field: 'mentions', value: { comment_id: 17001, media_id: 'MED-1' } }, { field: 'mentions', value: { media_id: 'MED-2' } }));
  assert.deepEqual(seen.map((e) => [e.type, e.commentId, e.mediaId]), [['post_mention', '17001', 'MED-1'], ['post_mention', '', 'MED-2']]);
  await deliver(w, w.delivery({ field: 'mentions', value: { text: 'nothing to find' } }, { field: 'mentions', value: 'not an object' }));
  assert.equal(seen.length, 2);
  assert.deepEqual(await eventsOf(w), [['skipped', 'webhook.malformed'], ['skipped', 'webhook.malformed']]);
});

test('a DM delivered as a "messages" change is handled like one in the messaging list', async () => {
  const w = await world();
  const seen = consumer(w);
  await deliver(w, w.delivery({ field: 'messages', value: { sender: { id: 'person' }, recipient: { id: w.igUserId }, timestamp: w.clock.t, message: { mid: 'chg-1', text: 'price?' } } }));
  await deliver(w, w.delivery({ field: 'messaging_postbacks', value: { sender: { id: 'person' }, recipient: { id: w.igUserId }, timestamp: w.clock.t, postback: { mid: 'chg-2', payload: 'P' } } }));
  assert.deepEqual(seen.map((e) => [e.type, e.mid]), [['dm', 'chg-1'], ['postback', 'chg-2']]);
  assert.ok((await threadOf(w)).last_user_message_at);
});

test('a comment delivered twice is handled once, and the duplicate is logged against its comment', async () => {
  const w = await world();
  const seen = consumer(w);
  const body = w.delivery(comment({ id: 'dup-1' }));
  await deliver(w, body);
  await deliver(w, body);
  assert.equal(seen.length, 1);
  const duplicates = (await w.events()).filter((e) => e.reason === 'webhook.duplicate');
  assert.deepEqual(duplicates.map((e) => [e.kind, e.comment_id, e.details.field]), [['webhook', 'dup-1', 'comments']]);
});

test('a Facebook comment delivered twice is logged as a duplicate against its comment too', async () => {
  const w = await world();
  consumer(w);
  const page = `PAGE-D-${w.tenant.id}`;
  await w.inTenant(`INSERT INTO fb_pages (page_id, tenant_id, access_token_enc) VALUES ($2, $1, 'x')`, [w.tenant.id, page]);
  const body = { object: 'page', entry: [{ id: page, changes: [{ field: 'feed', value: { item: 'comment', verb: 'add', comment_id: 'fdup-1', post_id: 'P-1', from: { id: 'person', name: 'Asha' }, message: 'LINK' } }] }] };
  await deliver(w, body);
  await deliver(w, body);
  const duplicates = (await w.events()).filter((e) => e.reason === 'webhook.duplicate');
  assert.deepEqual(duplicates.map((e) => e.comment_id), ['fdup-1']);
});

test('a Facebook post item that isn\'t a comment is not stored at all', async () => {
  const w = await world();
  const seen = consumer(w);
  const page = `PAGE-L-${w.tenant.id}`;
  await w.inTenant(`INSERT INTO fb_pages (page_id, tenant_id, access_token_enc) VALUES ($2, $1, 'x')`, [w.tenant.id, page]);
  await deliver(w, { object: 'page', entry: [{ id: page, changes: [{ field: 'feed', value: { item: 'reaction', verb: 'add', post_id: 'P-1', from: { id: 'person' } } }, { field: 'feed', value: { item: 'comment', verb: 'add', post_id: 'P-1' } }] }] });
  assert.deepEqual(await w.inTenant('SELECT field FROM inbound_events WHERE tenant_id = $1', [w.tenant.id]), []);
  assert.deepEqual(seen, []);
});

test('C-15: whichever word Meta uses for a delete, a comment whose delete arrived first gets nothing', async () => {
  for (const verb of ['remove', 'removed', 'delete', 'deleted']) {
    const w = await world();
    const seen = consumer(w);
    const id = uid('c');
    await comments(w, { id, verb });
    await comments(w, { id });
    assert.deepEqual(seen, [], verb);
    assert.deepEqual(await eventsOf(w), [['skipped', 'comment.deleted']], verb);
  }
});

test('C-16: two different edits of one comment are both seen, and a redelivered edit is not', async () => {
  const w = await world();
  const commentId = uid('c');
  await comments(w, { id: commentId, verb: 'edited', text: 'first edit' });
  await comments(w, { id: commentId, verb: 'edited', text: 'second edit' });
  await comments(w, { id: commentId, verb: 'edited', text: 'second edit' });
  assert.deepEqual((await w.events()).map((e) => [e.reason, e.details.cancelled ?? null]), [['comment.edited', 0], ['comment.edited', 0], ['webhook.duplicate', null]]);
});

test('C-17: a reply under one of our public replies is own_thread', async () => {
  const w = await world();
  const seen = consumer(w);
  await w.inTenant(`INSERT INTO outbound_jobs (tenant_id, channel, ig_user_id, kind, purpose, idempotency_key, status, message_id, expires_at) VALUES ($1, 'instagram', $2, 'public_reply', 'trigger', $3, 'sent', 'OUR-REPLY', $4::timestamptz)`, [w.tenant.id, w.igUserId, uid('pr'), new Date(w.clock.t + HOUR)]);
  await comments(w, { from: 'person', parent: 'OUR-REPLY', text: 'thanks' });
  assert.deepEqual(await eventsOf(w), [['skipped', 'own_thread']]);
  assert.deepEqual(seen, []);
});

test('C-17: Meta is asked who wrote a parent comment nobody here knows, with the account\'s token', async () => {
  const answers = { 'P-THEIRS': { from: { id: 'someone' } }, 'P-ERR': new Error('graph down') };
  const meta = scriptedMeta({ comments: answers });
  const w = await world({ meta });
  answers['P-OURS'] = { from: { id: w.igUserId } };
  const seen = consumer(w);
  await comments(w, { from: 'person', parent: 'P-OURS', text: 'price' });
  await comments(w, { from: 'person', parent: 'P-THEIRS', text: 'price' });
  await comments(w, { from: 'person', parent: 'P-ERR', text: 'price' });
  assert.deepEqual(await eventsOf(w), [['skipped', 'own_thread']]);
  assert.equal(seen.length, 2, 'a stranger\'s thread, and one Meta could not tell about, are ordinary comments');
  assert.deepEqual(meta.reads.filter((r) => r[0] === 'comment').map((r) => [r[1], r[2]]), [['P-OURS', 'token-1'], ['P-THEIRS', 'token-1'], ['P-ERR', 'token-1']]);
});

test('C-17: with no token Meta is not asked, and the reply is an ordinary comment', async () => {
  const meta = scriptedMeta({ comments: { 'P-1': { from: { id: 'whoever' } } } });
  const w = await world({ meta });
  const seen = consumer(w);
  await w.inTenant(`UPDATE ig_accounts SET access_token_enc = '' WHERE tenant_id = $1`, [w.tenant.id]);
  await comments(w, { from: 'person', parent: 'P-1', text: 'price' });
  assert.equal(seen.length, 1);
  assert.deepEqual(meta.reads, []);
});

test('PRD 4.4: on answering media, a comment with no timestamp has its time read from Meta, and the private reply expires 7 days less an hour from it', async () => {
  const answers = {};
  const meta = scriptedMeta({ comments: answers });
  const w = await world({ meta });
  answers['ts-1'] = { timestamp: new Date(w.clock.t - 2 * HOUR).toISOString() };
  const seen = consumer(w);
  await mapped(w, 'M-TS');
  await comments(w, { media: 'M-TS', id: 'ts-1' });
  assert.equal(+seen[0].expiresAt, w.clock.t - 2 * HOUR + 7 * DAY - HOUR);
  assert.deepEqual(meta.reads.map((r) => r.slice(0, 2)), [['comment', 'ts-1']]);
  await comments(w, { media: 'UNMAPPED-TS', id: 'ts-2' });
  assert.equal(+seen[1].expiresAt, w.clock.t + 7 * DAY - HOUR - 36 * HOUR, 'media nothing answers: no read, the received-at rule');
  assert.equal(meta.reads.length, 1);
});

test('PRD 4.4: when Meta can\'t say when a comment was made, the received-at rule applies', async () => {
  for (const answer of [null, { timestamp: 'not a date' }, new Error('graph down')]) {
    const meta = scriptedMeta({ comments: { 'na-1': answer } });
    const w = await world({ meta });
    const seen = consumer(w);
    await mapped(w, 'M-NA');
    await comments(w, { media: 'M-NA', id: 'na-1' });
    assert.equal(+seen[0].expiresAt, w.clock.t + 7 * DAY - HOUR - 36 * HOUR, JSON.stringify(answer?.message ?? answer));
  }
});

test('PRD 4.4: a comment that carries its own time, or an account with no token, needs no read from Meta', async () => {
  const meta = scriptedMeta({ comments: { x: { timestamp: '2020-01-01T00:00:00Z' } } });
  const w = await world({ meta });
  const seen = consumer(w);
  await mapped(w, 'M-OWN');
  await deliver(w, w.delivery({ field: 'comments', value: { id: uid('c'), text: 'LINK', timestamp: Math.floor((w.clock.t - HOUR) / 1000), from: { id: 'person' }, media: { id: 'M-OWN' } } }));
  assert.equal(+seen[0].expiresAt, Math.floor((w.clock.t - HOUR) / 1000) * 1000 + 7 * DAY - HOUR, 'a time in seconds');
  await deliver(w, w.delivery({ field: 'comments', value: { id: uid('c'), text: 'LINK', timestamp: w.clock.t - HOUR, from: { id: 'person2' }, media: { id: 'M-OWN' } } }));
  assert.equal(+seen[1].expiresAt, w.clock.t - HOUR + 7 * DAY - HOUR, 'a time in milliseconds');
  await w.inTenant(`UPDATE ig_accounts SET access_token_enc = '' WHERE tenant_id = $1`, [w.tenant.id]);
  await comments(w, { media: 'M-OWN', from: 'person3' });
  assert.equal(+seen[2].expiresAt, w.clock.t + 7 * DAY - HOUR - 36 * HOUR);
  assert.deepEqual(meta.reads, []);
});

test('PRD 6.7: the person\'s username is read once for a thread without one, and put on its "Needs a human" item', async () => {
  const meta = scriptedMeta({ people: { person: { username: 'asha_k' } } });
  const w = await world({ meta });
  await deliver(w, inMessage(w, { text: 'talk to a human' }));
  assert.equal((await threadOf(w)).username, 'asha_k');
  assert.deepEqual((await w.needsHuman()).map((i) => i.username), ['asha_k']);
  await deliver(w, inMessage(w, { text: 'hello?' }));
  assert.deepEqual(meta.reads.map((r) => r.slice(0, 2)), [['person', 'person']], 'a thread that has a name is not read again');
});

test('PRD 6.7: with no answer from Meta, or no token, the username stays blank and nothing breaks', async () => {
  const meta = scriptedMeta();
  const w = await world({ meta });
  await deliver(w, inMessage(w, { text: 'hi' }));
  assert.equal((await threadOf(w)).username, '');
  await w.inTenant(`UPDATE ig_accounts SET access_token_enc = '' WHERE tenant_id = $1`, [w.tenant.id]);
  await deliver(w, inMessage(w, { text: 'hi again' }));
  assert.equal(meta.reads.length, 1, 'no token: no read');
  const [row] = await w.inTenant('SELECT count(*)::int AS n FROM inbound_events WHERE tenant_id = $1 AND status = $2', [w.tenant.id, 'done']);
  assert.equal(row.n, 2);
});

test('Facebook: a complaint on a post linked to a reel is listed for a person; on an unlinked post it is not', async () => {
  const w = await world();
  consumer(w, false);
  const page = `PAGE-N-${w.tenant.id}`;
  await w.inTenant(`INSERT INTO fb_pages (page_id, tenant_id, access_token_enc) VALUES ($2, $1, 'x')`, [w.tenant.id, page]);
  await w.inTenant(`INSERT INTO fb_post_links (tenant_id, fb_page_id, fb_post_id, ig_media_id, status) VALUES ($1, $2, 'P-LINKED', 'M1', 'confirmed'), ($1, $2, 'P-SUGGESTED', 'M2', 'suggested')`, [w.tenant.id, page]);
  const feed = (post) => ({ object: 'page', entry: [{ id: page, changes: [{ field: 'feed', value: { item: 'comment', verb: 'add', comment_id: uid('fc'), post_id: post, from: { id: 'person', name: 'Asha' }, message: 'this is a fraud' } }] }] });
  await deliver(w, feed('P-LINKED'));
  await deliver(w, feed('P-SUGGESTED'));
  await deliver(w, feed('P-NONE'));
  assert.deepEqual((await w.needsHuman()).map((i) => [i.channel, i.kind, i.media_id]), [['facebook', 'negative_comment', 'P-LINKED']]);
});

test('C-16: in any-comment mode an edit without a complaint keeps the job', async () => {
  const w = await world();
  const auto = await automation(w, { matchMode: 'any', keywords: ['link'] });
  const commentId = uid('c');
  await w.inBusiness(() => w.compliance.enqueue(privateReply(w, { commentId, automationId: auto })));
  await comments(w, { id: commentId, verb: 'edited', text: 'nice reel' });
  assert.equal((await w.jobs())[0].status, 'queued');
});

test('a comment with a NUL or a broken character in it is stored and handled, cleaned', async () => {
  const w = await world();
  const seen = consumer(w);
  await comments(w, { text: 'LINK\0please' }, { text: 'LINK \uD800' });
  assert.deepEqual(seen.map((e) => e.text), ['LINKplease', 'LINK �']);
});
