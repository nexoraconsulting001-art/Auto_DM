// REFERRAL-50-DMS-2026-12-14 (migration 1090): the referrer's free DMs land when the referred business's real DMs reach
// billing_settings.referral_dm_reward_after_dms, counted from outbound_jobs as the compliance send path settles them. This
// file goes through the real send path (compliance.send, Instagram scripted): a send Meta refused, a tester's send, a
// test-purpose send, a dry run and a public reply count for nothing; the send that reaches the number gives the reward.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HOUR, dm, metaError, privateReply, scriptedIg, uid, world } from '../../p1/compliance/support.js';

const send = (w, action) => w.inBusiness(() => w.compliance.send(action));

test('the reward lands with the send that reaches the number; test sends, dry runs, failures and public replies do not count', async () => {
  const w = await world({ ig: scriptedIg([metaError({ status: 400, code: 100, kind: 'permission' })]) });
  const sql = (text, params) => w.db.platform.query(text, params);
  const [saved] = await sql('SELECT referral_dm_reward_on, referral_dm_reward_after_dms, referral_dm_reward_monthly_cap FROM billing_settings');
  await sql('UPDATE billing_settings SET referral_dm_reward_on = true, referral_dm_reward_after_dms = 3, referral_dm_reward_monthly_cap = 5');
  try {
    const referrer = await w.platform.tenants.create({ slug: `referrer-${process.pid}-${uid('r').toLowerCase()}`, name: 'Referrer' });
    // The business signed up through the referrer's link and has connected its account: the referral waits for its DMs.
    await sql(
      `INSERT INTO seller_referrals (tenant_id, referred_tenant_id, connected_at, connect_reward, connected_ig_user_id) VALUES ($1, $2, now(), 'waiting', $3)`,
      [referrer.id, w.tenant.id, w.igUserId],
    );
    const rewards = () => sql('SELECT * FROM referral_dm_rewards WHERE tenant_id = $1', [referrer.id]);
    const decided = async () => (await sql('SELECT connect_reward FROM seller_referrals WHERE referred_tenant_id = $1', [w.tenant.id]))[0].connect_reward;

    await w.messaged('person');
    assert.equal((await send(w, dm(w))).outcome, 'failed', 'Meta refused it');
    assert.equal((await send(w, dm(w, { isTest: true }))).outcome, 'sent');
    assert.equal((await send(w, dm(w, { purpose: 'test' }))).outcome, 'sent');
    assert.equal((await send(w, { kind: 'public_reply', accountId: w.igUserId, commentId: uid('c'), personId: 'person', idempotencyKey: uid('pr'), expiresAt: new Date(w.clock.t + HOUR), message: { text: 'Check your DMs!' } })).outcome, 'sent');
    await w.inBusiness(() => w.platform.compliance.updateSettings({ dryRun: true }));
    w.compliance.invalidateSwitches();
    await w.inBusiness(() => w.compliance.enqueue(privateReply(w, { personId: uid('p') })));
    await w.turn();
    await w.inBusiness(() => w.platform.compliance.updateSettings({ dryRun: false }));
    w.compliance.invalidateSwitches();
    assert.equal((await w.jobs()).at(-1).status, 'would_send');
    assert.deepEqual([await decided(), (await rewards()).length], ['waiting', 0], 'nothing real was sent');

    // Two real sends: not yet.
    for (let i = 0; i < 2; i++) assert.equal((await send(w, privateReply(w, { personId: uid('p') }))).outcome, 'sent');
    assert.deepEqual([await decided(), (await rewards()).length], ['waiting', 0]);
    // The third real send gives it, in that same send.
    assert.equal((await send(w, privateReply(w, { personId: uid('p') }))).outcome, 'sent');
    const [reward, ...more] = await rewards();
    assert.equal(more.length, 0);
    assert.deepEqual([reward.dms, reward.ig_user_id, Number(reward.referred_tenant_id)], [10000, w.igUserId, w.tenant.id]);
    assert.equal(await decided(), 'rewarded');
    // More sends give no more.
    assert.equal((await send(w, privateReply(w, { personId: uid('p') }))).outcome, 'sent');
    assert.equal((await rewards()).length, 1);
  } finally {
    await sql(
      'UPDATE billing_settings SET referral_dm_reward_on = $1, referral_dm_reward_after_dms = $2, referral_dm_reward_monthly_cap = $3',
      [saved.referral_dm_reward_on, saved.referral_dm_reward_after_dms ?? 50, saved.referral_dm_reward_monthly_cap],
    );
  }
});
