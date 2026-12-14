// REFERRAL-AND-GUARDS (2026-12-14, migration 1070): a business that signed up through a seller's referral link connects
// Instagram, and the referrer gets free DMs (billing_settings.referral_dm_reward_dms, 10,000 in total), usable from then
// until the end of the next month (referral_dm_reward_months, 2): what this month leaves carries into the next, then
// expires, and the DMs count like a running Extra DMs pack's units. Once per referred
// business, never twice for one Instagram account (a reconnect, a second business with the same account: the one-Free-per-
// Instagram-account rule of migration 741), at most referral_dm_reward_monthly_cap (5) a referrer a month, nothing without
// the referral link or with the setting off, and the referrer is told in-app. The money credit on the first paid plan is
// unchanged.
//
// A connect here is what ig-connect's complete() writes: the account claimed for the business (claimConnection), then its
// token saved (igAccounts.saveConnection), which is the moment the reward is decided, in that same transaction.
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { usageFor } from '../../../src/modules/usage/index.js';
import { createMeter } from '../../../src/modules/usage/meter.js';
import { claimConnection } from '../../../src/modules/ig-accounts/claim.js';
import { REWARD_NOTIFY_JOB, notifyReferralRewards, referrals as referralsModule } from '../../../src/modules/referrals/index.js';
import { withTenant } from '../../../src/tenancy.js';
import { call, world } from '../../p7/signup-plans/support.js';

let w;
let serial = 0;
before(async () => {
  w = await world();
  await w.setMode('public');
  await w.sql('UPDATE billing_settings SET referral_reward_paise = 50000');
});
after(async () => {
  await w?.ctx.notify?.close?.();
  await w?.close();
});
beforeEach(() => w.sql('UPDATE billing_settings SET referral_dm_reward_on = true, referral_dm_reward_dms = 10000, referral_dm_reward_months = 2, referral_dm_reward_monthly_cap = 5'));

const ig = () => `IGR${Date.now() % 1e8}${++serial}`;

/** A seller who signed up, with their code from referrals.get. */
async function referrer(name = `Referrer ${++serial}`) {
  const who = await w.person();
  const { started } = await w.signUp(who, { name });
  assert.equal(started.status, 201, started.text);
  const tenantId = started.json.tenantId;
  const headers = { ...who.headers, 'x-tenant-id': String(tenantId) };
  const get = async () => {
    const res = await call(w, '/api/v1/referrals', { headers });
    assert.equal(res.status, 200, res.text);
    return res.json;
  };
  return { who, tenantId, code: (await get()).code, get };
}

/** A business signed up by someone else, through `code`'s link (or with none). */
async function referred(code) {
  const { started } = await w.signUp(await w.person(), code ? { ref: code } : {});
  assert.equal(started.status, 201, started.text);
  return started.json.tenantId;
}

/** Connects `igUserId` to the business the way ig-connect's complete() does. Null when the account is refused (taken). */
async function connect(tenantId, igUserId) {
  const claim = await claimConnection(w.db.platform, 'instagram', { tenantId, accountId: igUserId, name: `ig${igUserId}` });
  if (!claim) return null;
  await withTenant({ id: tenantId }, () => w.ctx.repos.igAccounts.saveConnection({ igUserId, username: `ig${igUserId}`, token: `token-${igUserId}`, scopes: [] }));
  return claim;
}
const disconnect = (tenantId, igUserId) => withTenant({ id: tenantId }, () => w.ctx.repos.igAccounts.disconnect(igUserId, { actor: 'user:1' }));

const rewardsOf = (referrerId) => w.sql('SELECT * FROM referral_dm_rewards WHERE tenant_id = $1 ORDER BY id', [referrerId]);
const referralOf = async (referredId) => (await w.sql('SELECT * FROM seller_referrals WHERE referred_tenant_id = $1', [referredId]))[0];
const dmsOf = (tenantId) => withTenant({ id: tenantId }, async () => (await usageFor(w.ctx).meter.dmsNow()).meter);
/** The start of the month `ahead` months from now, in India, as an instant. */
const monthStart = (ahead) => {
  const ist = new Date(Date.now() + 330 * 60_000);
  return new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth() + ahead, 1) - 330 * 60_000);
};

test('the defaults are settings: on, 10,000 DMs, this month and the next, 5 a month', async () => {
  const [s] = await w.sql('SELECT referral_dm_reward_on, referral_dm_reward_dms, referral_dm_reward_months, referral_dm_reward_monthly_cap FROM billing_settings');
  // beforeEach writes the migration's own defaults back; the column defaults are what a fresh install gets.
  const defaults = await w.sql(
    `SELECT column_name, column_default FROM information_schema.columns WHERE table_name = 'billing_settings' AND column_name LIKE 'referral_dm_reward_%' ORDER BY column_name`,
  );
  assert.deepEqual(Object.fromEntries(defaults.map((d) => [d.column_name, d.column_default])), {
    referral_dm_reward_dms: '10000', referral_dm_reward_monthly_cap: '5', referral_dm_reward_months: '2', referral_dm_reward_on: 'true',
  });
  assert.deepEqual(s, { referral_dm_reward_on: true, referral_dm_reward_dms: 10000, referral_dm_reward_months: 2, referral_dm_reward_monthly_cap: 5 });
  assert.deepEqual(referralsModule.owns.jobs, [REWARD_NOTIFY_JOB]);
});

test('a referred business connecting Instagram gives the referrer 10,000 free DMs for this month and the next, once', async () => {
  const ravi = await referrer();
  const before = await dmsOf(ravi.tenantId);
  const friend = await referred(ravi.code);
  const account = ig();

  // Signed up only: nothing yet.
  let seen = await ravi.get();
  assert.deepEqual(seen.stages, { signed_up: 1, connected: 0, rewarded: 0 });
  assert.equal(seen.referrals[0].stage, 'signed_up');
  assert.deepEqual(seen.dmReward, { on: true, dms: 10000, months: 2, monthlyCap: 5 });

  assert.ok(await connect(friend, account));
  const [reward, ...more] = await rewardsOf(ravi.tenantId);
  assert.equal(more.length, 0);
  assert.deepEqual([Number(reward.referred_tenant_id), reward.ig_user_id, reward.dms], [friend, account, 10000]);
  assert.equal(+new Date(reward.ends_at), +monthStart(2), 'the DMs count until the end of next month, in India');
  assert.equal((await referralOf(friend)).connect_reward, 'rewarded');

  // The referrer's allowance this month: the plan's DMs plus the reward, as a pack's units would be.
  const now = await dmsOf(ravi.tenantId);
  assert.equal(now.packUnits, before.packUnits + 10000);
  assert.equal(now.allowance, before.allowance + 10000);
  // The referred business gets nothing.
  assert.equal((await dmsOf(friend)).packUnits, 0);

  seen = await ravi.get();
  assert.deepEqual(seen.stages, { signed_up: 1, connected: 1, rewarded: 1 });
  assert.deepEqual([seen.referrals[0].stage, seen.referrals[0].dms, seen.rewardedDms], ['rewarded', 10000, 10000]);
  assert.equal(JSON.stringify(seen).includes(account), false, 'nothing of the referred business is shown');

  // The money credit is unchanged: still pending until the referred business pays, then credited as before.
  assert.equal((await referralOf(friend)).state, 'pending');
  await w.changePlan(friend, 't1', { source: 'billing', actor: 'billing' });
  assert.deepEqual([(await referralOf(friend)).state, Number((await referralOf(friend)).reward_paise)], ['credited', 50000]);
  assert.equal((await rewardsOf(ravi.tenantId)).length, 1, 'paying adds no DMs');
});

test('10,000 DMs in total: given on the 28th, 6,000 used over plan this month leave 4,000 for next month, then none', async () => {
  const shop = await referrer();
  const friend = await referred(shop.code);
  await connect(friend, ig());
  // As if given on 28 October 2026 (in India): usable until the end of November.
  await w.sql(
    `UPDATE referral_dm_rewards SET month = '2026-10-01', starts_at = '2026-10-28T12:00:00+05:30', ends_at = '2026-12-01T00:00:00+05:30' WHERE tenant_id = $1`,
    [shop.tenantId],
  );
  let clock = +new Date('2026-10-29T12:00:00+05:30');
  const meter = createMeter({ db: w.ctx.db, config: { usageNow: () => clock } });
  const asShop = (fn) => withTenant({ id: shop.tenantId }, fn);
  let n = 0;
  // One accepted send of `quantity` DMs, counted and the month's row kept current, as accepted() and checkAlerts() do.
  const send = (quantity) => asShop(async () => {
    assert.equal(await meter.record({ meter: 'dms', quantity, key: `dm-test:${shop.tenantId}:${++n}`, at: new Date(clock) }), true);
    return (await meter.dmsNow(new Date(clock))).meter;
  });
  const meterNow = () => asShop(async () => (await meter.dmsNow(new Date(clock))).meter);
  const mayOneMore = () => asShop(() => meter.hasDmsLeft());

  // October, after the reward: the plan's DMs plus all 10,000.
  let october = await meterNow();
  const plan = october.included;
  assert.equal(typeof plan, 'number', 'the referrer is on a plan with a DM limit');
  assert.deepEqual([october.packUnits, october.allowance], [10000, plan + 10000]);
  // The plan's DMs and 6,000 over them: 4,000 left this month.
  october = await send(plan + 6000);
  assert.deepEqual([october.left, await mayOneMore()], [4000, true]);

  // November: what October left, 4,000, and no more.
  clock = +new Date('2026-11-10T12:00:00+05:30');
  let november = await meterNow();
  assert.deepEqual([november.used, november.packUnits, november.allowance], [0, 4000, plan + 4000]);
  november = await send(plan + 3999);
  assert.equal(await mayOneMore(), true, 'the 4,000th over-plan DM may go');
  november = await send(1);
  assert.deepEqual([november.left, november.over], [0, true]);
  assert.equal(await mayOneMore(), false, 'the 4,001st over-plan DM is refused, as at any limit');

  // December: the reward has ended; nothing is left of it.
  clock = +new Date('2026-12-05T12:00:00+05:30');
  const december = await meterNow();
  assert.deepEqual([december.packUnits, december.allowance], [0, plan]);

  // Never more than its 10,000 in all: unused in October, November gets the 10,000 and not 20,000.
  const other = await referrer();
  await connect(await referred(other.code), ig());
  await w.sql(
    `UPDATE referral_dm_rewards SET month = '2026-10-01', starts_at = '2026-10-28T12:00:00+05:30', ends_at = '2026-12-01T00:00:00+05:30' WHERE tenant_id = $1`,
    [other.tenantId],
  );
  clock = +new Date('2026-11-10T12:00:00+05:30');
  const quiet = await withTenant({ id: other.tenantId }, async () => (await meter.dmsNow(new Date(clock))).meter);
  assert.equal(quiet.packUnits, 10000);
});

test('no second reward: a reconnect, a disconnect and reconnect, a second account, or a second business with the same account', async () => {
  const meera = await referrer();
  const first = await referred(meera.code);
  const account = ig();
  await connect(first, account);
  assert.equal((await rewardsOf(meera.tenantId)).length, 1);

  // The same business reconnects (a new token), disconnects and connects again, and connects another account.
  await connect(first, account);
  await disconnect(first, account);
  await connect(first, account);
  await connect(first, ig());
  assert.equal((await rewardsOf(meera.tenantId)).length, 1, 'once per referred business');

  // A second business, through the same link, with the same Instagram account. On Free, the one-Free-per-Instagram-account
  // rule of migration 741 refuses the account itself.
  await disconnect(first, account);
  const second = await referred(meera.code);
  assert.equal(await connect(second, account), null, 'the account already had a Free plan');
  assert.equal((await referralOf(second)).connect_reward, '', 'never connected, nothing decided');
  // On a paid plan the account may move to it, and still earns nothing: it was rewarded once already.
  await w.changePlan(second, 't1', { source: 'console' });
  assert.ok(await connect(second, account));
  assert.deepEqual([(await referralOf(second)).connect_reward, (await rewardsOf(meera.tenantId)).length], ['instagram_used', 1]);

  // Through another referrer's link, the same: one account earns one reward, whoever's link it came through.
  const kiran = await referrer();
  await disconnect(second, account);
  const third = await referred(kiran.code);
  await w.changePlan(third, 't1', { source: 'console' });
  assert.ok(await connect(third, account));
  assert.deepEqual([(await referralOf(third)).connect_reward, (await rewardsOf(kiran.tenantId)).length], ['instagram_used', 0]);

  // An account the business had before on another business (never rewarded) does not earn either: the seller isn't new.
  const used = ig();
  const elsewhere = await referred(null);
  await connect(elsewhere, used);
  await disconnect(elsewhere, used);
  const fourth = await referred(kiran.code);
  await w.changePlan(fourth, 't1', { source: 'console' });
  assert.ok(await connect(fourth, used));
  assert.deepEqual([(await referralOf(fourth)).connect_reward, (await rewardsOf(kiran.tenantId)).length], ['instagram_used', 0]);

  // The referrer's own Instagram account on the referred business is a self-referral: blocked (741), never rewarded.
  const own = ig();
  const sana = await referrer();
  await connect(sana.tenantId, own);
  await disconnect(sana.tenantId, own);
  const alt = await referred(sana.code);
  await w.changePlan(alt, 't1', { source: 'console' });
  assert.ok(await connect(alt, own));
  assert.deepEqual([(await referralOf(alt)).state, (await referralOf(alt)).connect_reward, (await rewardsOf(sana.tenantId)).length], ['blocked', 'blocked', 0]);
});

test('two connects of one referred business at once give one reward', async () => {
  const asha = await referrer();
  const friend = await referred(asha.code);
  const account = ig();
  await w.platform.tenants.linkIgAccount(friend, account, `ig${account}`);
  const save = () => withTenant({ id: friend }, () => w.ctx.repos.igAccounts.saveConnection({ igUserId: account, token: `token-${account}`, scopes: [] }));
  await Promise.all([save(), save(), save()]);
  assert.equal((await rewardsOf(asha.tenantId)).length, 1);
});

test('at most 5 rewarded referrals a referrer a month; the next month counts again', async () => {
  const shop = await referrer();
  const businesses = [];
  for (let i = 0; i < 6; i++) businesses.push(await referred(shop.code));
  for (const business of businesses) await connect(business, ig());
  const rewards = await rewardsOf(shop.tenantId);
  assert.equal(rewards.length, 5);
  assert.equal((await referralOf(businesses[5])).connect_reward, 'monthly_cap');
  assert.equal((await dmsOf(shop.tenantId)).packUnits, 50000);
  const seen = await shop.get();
  assert.deepEqual(seen.stages, { signed_up: 6, connected: 6, rewarded: 5 });

  // The cap is a setting.
  await w.sql('UPDATE billing_settings SET referral_dm_reward_monthly_cap = 6');
  const seventh = await referred(shop.code);
  await connect(seventh, ig());
  assert.equal((await rewardsOf(shop.tenantId)).length, 6);

  // Next month (the rewards moved back a month, as if given last month): the referrer may earn again.
  await w.sql('UPDATE billing_settings SET referral_dm_reward_monthly_cap = 5');
  await w.sql(`UPDATE referral_dm_rewards SET month = (month - interval '1 month')::date WHERE tenant_id = $1`, [shop.tenantId]);
  const eighth = await referred(shop.code);
  await connect(eighth, ig());
  assert.equal((await referralOf(eighth)).connect_reward, 'rewarded');
  // The sixth, capped when it connected, was decided then and stays without a reward on a reconnect.
  await connect(businesses[5], ig());
  assert.equal((await referralOf(businesses[5])).connect_reward, 'monthly_cap');
});

test('no reward without the referral link', async () => {
  const before = await w.sql('SELECT count(*)::int AS n FROM referral_dm_rewards');
  const plain = await referred(null);
  await connect(plain, ig());
  assert.equal((await referralOf(plain)), undefined);
  assert.deepEqual(await w.sql('SELECT count(*)::int AS n FROM referral_dm_rewards'), before);
});

test('with the setting off there is no reward, and the connect is decided then; the DMs and months are settings', async () => {
  const shop = await referrer();
  await w.sql('UPDATE billing_settings SET referral_dm_reward_on = false');
  const off = await referred(shop.code);
  await connect(off, ig());
  assert.deepEqual([(await referralOf(off)).connect_reward, (await rewardsOf(shop.tenantId)).length], ['off', 0]);
  assert.equal((await shop.get()).dmReward.on, false);

  // On again: the business that connected while it was off stays without one; a new one earns the set amount.
  await w.sql('UPDATE billing_settings SET referral_dm_reward_on = true, referral_dm_reward_dms = 2500, referral_dm_reward_months = 1');
  await connect(off, ig());
  assert.equal((await rewardsOf(shop.tenantId)).length, 0);
  const on = await referred(shop.code);
  await connect(on, ig());
  const [reward] = await rewardsOf(shop.tenantId);
  assert.deepEqual([reward.dms, +new Date(reward.ends_at)], [2500, +monthStart(1)]);
});

test('the referrer is told in-app once when the reward lands', async () => {
  const shop = await referrer();
  const friend = await referred(shop.code);
  await connect(friend, ig());
  const [reward] = await rewardsOf(shop.tenantId);
  assert.equal(reward.notified_at, null);

  assert.ok((await notifyReferralRewards(w.ctx)) >= 1);
  assert.equal(await notifyReferralRewards(w.ctx), 0, 'told once');
  const events = await w.sql(`SELECT kind, event_key, data, link FROM notification_events WHERE tenant_id = $1 AND kind = 'referral.rewarded'`, [shop.tenantId]);
  assert.deepEqual(events.map((e) => [e.event_key, e.data, e.link]), [[`referral_reward:${reward.id}`, { rewardId: Number(reward.id), dms: 10000 }, '/referrals']]);
  assert.ok((await rewardsOf(shop.tenantId))[0].notified_at);
  // The referred business is told nothing.
  assert.equal((await w.sql(`SELECT count(*)::int AS n FROM notification_events WHERE tenant_id = $1 AND kind = 'referral.rewarded'`, [friend]))[0].n, 0);

  // Handed out to the referrer's owner, in-app.
  await w.ctx.notify.settle();
  const inapp = await w.sql(`SELECT title, body, link FROM notifications WHERE tenant_id = $1 AND kind = 'referral.rewarded'`, [shop.tenantId]);
  assert.equal(inapp.length, 1);
  assert.deepEqual([inapp[0].title, inapp[0].link], ['You got 10000 free DMs', '/referrals']);
});

test('a business sees only its own rewards', async () => {
  const shop = await referrer();
  const friend = await referred(shop.code);
  await connect(friend, ig());
  const own = await withTenant({ id: shop.tenantId }, () => w.db.query('SELECT count(*)::int AS n FROM referral_dm_rewards'));
  const other = await withTenant({ id: friend }, () => w.db.query('SELECT count(*)::int AS n FROM referral_dm_rewards'));
  assert.deepEqual([own[0].n, other[0].n], [1, 0]);
  // Business code may mark a reward told, and change nothing else of it.
  await assert.rejects(withTenant({ id: shop.tenantId }, () => w.db.query('UPDATE referral_dm_rewards SET dms = 99999')), /permission denied/);
});

// REVIEW-FIX-PIECE-C-2026-12-14. What a month draws from a reward is written on the reward when the DMs are counted
// (referral_dm_reward_draws), from the plan and packs the business had then: a later plan change, or a month row whose
// plan figures were never brought up to date, can never give used DMs back, and the draws never add up to more than the
// reward's DMs. A reward is taken back when its referral turns out to be a self-referral. The fact that an Instagram
// account earned a reward outlives the businesses. A failure deciding the reward never fails the Instagram connect.

/** A meter whose clock the test sets, for the business `id`: what the month shows, and sends counted at that time. */
function clocked(id, at) {
  let clock = +new Date(at);
  const meter = createMeter({ db: w.ctx.db, config: { usageNow: () => clock } });
  const inside = (fn) => withTenant({ id }, fn);
  let n = 0;
  return {
    at: (when) => { clock = +new Date(when); },
    meterNow: () => inside(async () => (await meter.dmsNow(new Date(clock))).meter),
    /** Counted only, as the reconcile job or a send whose alert check never ran: the month's plan figures stay unset. */
    count: (quantity) => inside(async () => assert.equal(await meter.record({ meter: 'dms', quantity, key: `dm-rf:${id}:${++n}`, at: new Date(clock) }), true)),
    send: (quantity) => inside(async () => {
      assert.equal(await meter.record({ meter: 'dms', quantity, key: `dm-rf:${id}:${++n}`, at: new Date(clock) }), true);
      return (await meter.dmsNow(new Date(clock))).meter;
    }),
    mayOneMore: () => inside(() => meter.hasDmsLeft()),
  };
}
/** The referrer's reward, as if given on 1 December 2026: usable in December and January. */
const decemberReward = (referrerId) => w.sql(
  `UPDATE referral_dm_rewards SET month = '2026-12-01', starts_at = '2026-12-01T00:00:00+05:30', ends_at = '2027-02-01T00:00:00+05:30' WHERE tenant_id = $1`,
  [referrerId],
);
const drawnOf = async (referrerId) => Number((await w.sql(
  'SELECT COALESCE(sum(d.used), 0)::bigint AS n FROM referral_dm_reward_draws d JOIN referral_dm_rewards r ON r.id = d.reward_id WHERE r.tenant_id = $1',
  [referrerId],
))[0].n);

test('an upgrade after a month that drew on the reward does not give those DMs back next month', async () => {
  const shop = await referrer();
  await connect(await referred(shop.code), ig());
  await decemberReward(shop.tenantId);
  const m = clocked(shop.tenantId, '2026-12-10T12:00:00+05:30');
  const free = (await m.meterNow()).included;
  // On Free: the plan's DMs and 5,000 more, from the reward.
  await m.send(free + 5000);
  // Upgraded on 20 December: the month's row now shows the bigger plan.
  m.at('2026-12-20T12:00:00+05:30');
  await w.changePlan(shop.tenantId, 't1', { source: 'console' });
  const upgraded = await m.meterNow();
  assert.ok(upgraded.included > free + 5000, 'December is now within the new plan');
  // January: 5,000 left, not the full 10,000 again.
  m.at('2027-01-10T12:00:00+05:30');
  assert.equal((await m.meterNow()).packUnits, 5000);
  assert.equal(await drawnOf(shop.tenantId), 5000);
});

test('a downgrade draws what the smaller plan leaves uncovered, and the reward never gives more than its DMs', async () => {
  const shop = await referrer();
  await w.changePlan(shop.tenantId, 't1', { source: 'console' });
  await connect(await referred(shop.code), ig());
  await decemberReward(shop.tenantId);
  const m = clocked(shop.tenantId, '2026-12-10T12:00:00+05:30');
  await m.send(8000); // within Automation's DMs: nothing drawn
  assert.equal(await drawnOf(shop.tenantId), 0);
  m.at('2026-12-20T12:00:00+05:30');
  await w.changePlan(shop.tenantId, 'free', { source: 'console' });
  const free = (await m.meterNow()).included;
  // On Free the month's allowance is Free's DMs and the reward's 10,000: what is left of it is what December may still send.
  const left = free + 10000 - 8000;
  const december = await m.send(left);
  assert.deepEqual([december.left, await m.mayOneMore()], [0, false]);
  assert.equal(await drawnOf(shop.tenantId), 10000, 'all of it, and no more');
  m.at('2027-01-10T12:00:00+05:30');
  assert.equal((await m.meterNow()).packUnits, 0);
  // Upgraded again in January: still nothing comes back.
  await w.changePlan(shop.tenantId, 't1', { source: 'console' });
  assert.equal((await m.meterNow()).packUnits, 0);
});

test('a month whose plan figures were never kept current still draws on the reward', async () => {
  const shop = await referrer();
  await connect(await referred(shop.code), ig());
  await decemberReward(shop.tenantId);
  const m = clocked(shop.tenantId, '2026-12-10T12:00:00+05:30');
  const free = (await m.meterNow()).included;
  await w.sql(`DELETE FROM usage_months WHERE tenant_id = $1 AND meter = 'dms'`, [shop.tenantId]);
  await m.count(free + 3000);
  const [row] = await w.sql(`SELECT used, included FROM usage_months WHERE tenant_id = $1 AND meter = 'dms' AND month = '2026-12-01'`, [shop.tenantId]);
  assert.deepEqual([Number(row.used), row.included], [free + 3000, null], 'the month row never had its plan figures written');
  m.at('2027-01-10T12:00:00+05:30');
  assert.equal((await m.meterNow()).packUnits, 7000);
});

test('a referral blocked after it was rewarded takes the reward back, and says why', async () => {
  // The referrer had no Instagram yet; the referred business connects X and the referrer is rewarded.
  const ana = await referrer();
  await w.changePlan(ana.tenantId, 't1', { source: 'console' });
  const friend = await referred(ana.code);
  const account = ig();
  await connect(friend, account);
  assert.equal((await rewardsOf(ana.tenantId)).length, 1);
  assert.equal((await dmsOf(ana.tenantId)).packUnits, 10000);
  // Then the referrer connects X too: a self-referral, blocked by migration 741, and the reward goes with it.
  await disconnect(friend, account);
  assert.ok(await connect(ana.tenantId, account));
  assert.equal((await referralOf(friend)).state, 'blocked');
  const [reward] = await rewardsOf(ana.tenantId);
  assert.ok(reward.voided_at, 'voided');
  assert.match(reward.void_reason, /^referral_blocked/);
  assert.ok(+new Date(reward.ends_at) <= Date.now(), 'it no longer counts');
  assert.equal((await dmsOf(ana.tenantId)).packUnits, 0, 'its unused DMs are gone');
  const seen = await ana.get();
  assert.deepEqual([seen.stages.rewarded, seen.rewardedDms], [0, 0]);
  // And the referrer is never told of a reward taken back before the notice went out.
  await notifyReferralRewards(w.ctx);
  assert.equal((await rewardsOf(ana.tenantId))[0].notified_at, null);
  assert.equal((await w.sql(`SELECT count(*)::int AS n FROM notification_events WHERE tenant_id = $1 AND kind = 'referral.rewarded'`, [ana.tenantId]))[0].n, 0);
});

test('deleting the referred business, or the referrer, keeps the account from earning a second reward', async () => {
  const ravi = await referrer();
  const first = await referred(ravi.code);
  const account = ig();
  await connect(first, account);
  await w.sql('DELETE FROM tenants WHERE id = $1', [first]);
  const [kept] = await rewardsOf(ravi.tenantId);
  assert.deepEqual([kept?.ig_user_id, kept?.referred_tenant_id, kept?.referral_id], [account, null, null], 'the reward row stays');
  assert.equal((await dmsOf(ravi.tenantId)).packUnits, 10000, 'and still counts for the referrer');

  const second = await referred(ravi.code);
  assert.ok(await connect(second, account));
  assert.deepEqual([(await referralOf(second)).connect_reward, (await rewardsOf(ravi.tenantId)).length], ['instagram_used', 1]);

  // The referrer goes too: the account has still earned its one reward.
  await w.sql('DELETE FROM tenants WHERE id = ANY($1::int[])', [[ravi.tenantId, second]]);
  const kiran = await referrer();
  const third = await referred(kiran.code);
  assert.ok(await connect(third, account));
  assert.deepEqual([(await referralOf(third)).connect_reward, (await rewardsOf(kiran.tenantId)).length], ['instagram_used', 0]);
});

test('a failure deciding the reward never fails the Instagram connect; the next connect decides it again', async () => {
  const shop = await referrer();
  const friend = await referred(shop.code);
  const account = ig();
  await w.sql(`CREATE FUNCTION test_reward_fails() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'forced reward failure'; END $$`);
  await w.sql('CREATE TRIGGER test_reward_fails BEFORE INSERT ON referral_dm_rewards FOR EACH ROW EXECUTE FUNCTION test_reward_fails()');
  try {
    assert.ok(await connect(friend, account), 'the connect succeeds');
  } finally {
    await w.sql('DROP TRIGGER test_reward_fails ON referral_dm_rewards');
    await w.sql('DROP FUNCTION test_reward_fails()');
  }
  const [saved] = await w.sql('SELECT status, access_token_enc <> $2 AS has_token FROM ig_accounts WHERE tenant_id = $1 AND ig_user_id = $3', [friend, '', account]);
  assert.deepEqual([saved?.status, saved?.has_token], ['active', true], 'the token is saved');
  assert.equal((await referralOf(friend)).connect_reward, 'error', 'the failure is on record');
  assert.equal((await rewardsOf(shop.tenantId)).length, 0);
  // The next connect of the same account decides it again.
  await connect(friend, account);
  assert.deepEqual([(await referralOf(friend)).connect_reward, (await rewardsOf(shop.tenantId)).length], ['rewarded', 1]);
});
