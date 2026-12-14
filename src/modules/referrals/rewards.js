import { log, reportError } from '../../platform/log.js';
import { withTenant } from '../../tenancy.js';

/**
 * Free DMs for a referral (REFERRAL-AND-GUARDS, migrations 1070 and 1090). The reward itself is given by the database, in
 * the same transaction as the send that earns it: when the referred business, having connected Instagram through the
 * referral (reward_referral_on_connect, run by the ig_accounts trigger when a token is saved, records the account), has a
 * DM recorded as sent and its real DMs reach billing_settings.referral_dm_reward_after_dms (reward_referral_after_dms, run
 * by the outbound_jobs trigger), under the referral row's lock, so it is given once whatever runs again: one row per
 * referral, per referred business and per Instagram account. Its DMs count in the referrer's allowance through the meter
 * (usage/meter.js), like a running DM pack, and the usage module's every-minute sweep puts any DMs held at the limit back
 * in the queue.
 *
 * What is left here is telling the referrer, in-app, through the notifications service: each reward not yet told is
 * marked and its event written in one transaction inside the referrer's business, so two workers never tell it twice and a
 * reward is never marked told without its event.
 */
export const REWARD_NOTIFY_JOB = 'referrals.notify_rewards';
const BATCH = 100;

/** Tells every referrer whose reward has landed and not been told yet. -> how many were told */
export async function notifyReferralRewards({ db, notify }) {
  if (!notify?.emit) return 0;
  const platformDb = db.platform ?? db;
  const due = await platformDb.query(`SELECT id, tenant_id FROM referral_dm_rewards WHERE notified_at IS NULL AND voided_at IS NULL ORDER BY id LIMIT ${BATCH}`);
  let told = 0;
  for (const row of due) {
    const business = Number(row.tenant_id);
    try {
      const done = await withTenant({ id: business }, () => db.tx(async (t) => {
        const [reward] = await t.query(
          'UPDATE referral_dm_rewards SET notified_at = now() WHERE tenant_id = $1 AND id = $2 AND notified_at IS NULL AND voided_at IS NULL RETURNING id, dms',
          [business, row.id],
        );
        if (!reward) return false;
        await notify.emit({ event: 'referral.rewarded', tenantId: business, key: `referral_reward:${reward.id}`, data: { rewardId: Number(reward.id), dms: Number(reward.dms) } }, t);
        return true;
      }));
      if (done) told += 1;
    } catch (err) {
      reportError(err, { msg: 'referrals.reward_notify_failed', tenantId: business, job: REWARD_NOTIFY_JOB });
    }
  }
  if (told) log.info('referrals.rewards_told', { told });
  return told;
}
