import { BILLING_ROUTE_OWNERS } from '../../contracts/api/billing.js';
import { REFERRAL_STATES, referralLink } from '../../contracts/billing.js';
import { platformSiteUrlOf } from '../../config.js';
import { reportError } from '../../platform/log.js';
import { tenantId } from '../../tenancy.js';
import { referralCodesRepo } from './repo.js';
import { REWARD_NOTIFY_JOB, notifyReferralRewards } from './rewards.js';
import { referralLinkHook } from './service.js';

export { REWARD_NOTIFY_JOB, notifyReferralRewards } from './rewards.js';
export { notePaymentMethod, normalizeReferralCode, paymentMarkKey, platformLinkIn, recordReferral, referralLinkHook } from './service.js';

/**
 * Referrals between sellers (PRD 5.20). Track signup-plans. Not the shoppers' referral rewards of 9.21, which are the
 * loyalty module's.
 *
 * Owns seller_referral_codes and seller_referrals (701), and seller_payment_marks with the triggers of migration 741, and
 * payment_mark_keys (1046): the key payment-method marks are made with, stored encrypted (paymentMarkKey, service.js).
 *
 * - Each account's code, made on first read (repos.referralCodes.code(), repo.js), and its link to the sign-up page
 *   (referralLink in the billing contract): answered by referrals.get for the console and the owner app, and behind the
 *   Free plan's badge on the creator page (the creator module).
 * - The referral row when a referred account signs up: recordReferral(t, ...) (service.js), called by the signup module
 *   inside its transaction, through db.platform. tenant_id is the referrer, referred_tenant_id unique: referred once.
 * - Self-referrals blocked: the same person or phone at sign-up (service.js), the same Instagram account when either
 *   business connects it, and the same payment method when billing records one (notePaymentMethod): both in the database.
 * - The credit, once, when the referred account starts a paid plan: the plan_changes trigger of migration 741 credits only
 *   a pending row, with billing_settings.referral_reward_paise, so a repeated paid event finds nothing to do. The credit is
 *   paid out to the referrer as free days of their plan by billing (billing/referral-days.js, R7-MONEY-3b, provisional).
 * - Free DMs to the referrer once the referred business, having connected Instagram through the referral, has sent its
 *   first billing_settings.referral_dm_reward_after_dms real DMs (migrations 1070 and 1090, rewards.js). The connect only
 *   records the account and what rules it out; the reward is given by the database when a DM is recorded as sent (the
 *   outbound_jobs trigger), in that send's own transaction, under the referral's lock: once per referred business and per
 *   Instagram account, at most billing_settings.referral_dm_reward_monthly_cap a month counted in the month it is given;
 *   counted by the meter like a DM pack; the referrer is told in-app by the referrals.notify_rewards job.
 * - A referral link is never put inside a DM (4.10): beforeAutomationLaunch refuses an automation whose link or messages
 *   carry one, or any link to the platform's own pages.
 * - referrals.get answers counts, states and dates only: nothing of a referred business is shown to the referrer.
 */
const API = BILLING_ROUTE_OWNERS.referrals;

export const referrals = {
  name: 'referrals',
  owns: {
    migrations: ['741_signup_referrals.sql', '1046_payment_mark_key.sql', '1070_referral_connect_reward.sql', '1090_referral_reward_after_dms.sql'],
    tables: ['seller_referral_codes', 'seller_referrals', 'seller_payment_marks', 'payment_mark_keys', 'referral_dm_rewards', 'referral_dm_reward_draws', 'referral_rewarded_instagram'],
    api: API, store: [], platform: [], jobs: [REWARD_NOTIFY_JOB],
  },
  repos: (db) => ({ referralCodes: referralCodesRepo(db) }),
  api: (ctx) => ({
    async 'referrals.get'() {
      const { repos, db, config } = ctx;
      const code = await repos.referralCodes.code();
      const [settings] = await db.query(
        `SELECT referral_reward_paise, referral_dm_reward_on, referral_dm_reward_dms, referral_dm_reward_months, referral_dm_reward_monthly_cap,
                referral_dm_reward_after_dms FROM billing_settings LIMIT 1`,
      );
      const rows = await db.query(
        `SELECT state, count(*)::int AS n, COALESCE(sum(reward_paise) FILTER (WHERE state = 'credited'), 0)::bigint AS credited
         FROM seller_referrals WHERE tenant_id = $1 GROUP BY state`,
        [tenantId()],
      );
      const counts = Object.fromEntries(REFERRAL_STATES.map((state) => [state, 0]));
      let creditedPaise = 0;
      for (const row of rows) {
        counts[row.state] = row.n;
        creditedPaise += Number(row.credited);
      }
      // Each referral by its stage (signed up, connected Instagram, active: sent its first DMs, rewarded): dates, the stage and
      // the DMs only, newest first. A reward taken back (its referral blocked later, migration 1070) no longer counts.
      const list = await db.query(
        `SELECT r.created_at, r.connected_at, r.active_at, d.dms, d.created_at AS rewarded_at
         FROM seller_referrals r LEFT JOIN referral_dm_rewards d ON d.referral_id = r.id AND d.voided_at IS NULL
         WHERE r.tenant_id = $1 ORDER BY r.id DESC`,
        [tenantId()],
      );
      const iso = (v) => (v ? new Date(v).toISOString() : null);
      const all = list.map((row) => ({
        stage: row.rewarded_at ? 'rewarded' : row.active_at ? 'active' : row.connected_at ? 'connected' : 'signed_up',
        signedUpAt: iso(row.created_at), connectedAt: iso(row.connected_at), activeAt: iso(row.active_at ?? row.rewarded_at), rewardedAt: iso(row.rewarded_at),
        dms: row.dms === null ? 0 : Number(row.dms),
      }));
      // Every referral has signed up; a rewarded one has also connected and been active.
      const stages = {
        signed_up: all.length, connected: all.filter((r) => r.connectedAt).length, active: all.filter((r) => r.activeAt).length,
        rewarded: all.filter((r) => r.stage === 'rewarded').length,
      };
      const rewardedDms = all.reduce((sum, r) => sum + r.dms, 0);
      return {
        code, link: referralLink(platformSiteUrlOf(config), code), rewardPaise: Number(settings?.referral_reward_paise ?? 0), counts, creditedPaise,
        dmReward: {
          on: Boolean(settings?.referral_dm_reward_on), dms: Number(settings?.referral_dm_reward_dms ?? 0),
          months: Number(settings?.referral_dm_reward_months ?? 0), monthlyCap: Number(settings?.referral_dm_reward_monthly_cap ?? 0),
          afterDms: Number(settings?.referral_dm_reward_after_dms ?? 0),
        },
        stages, rewardedDms, referrals: all.slice(0, 100),
      };
    },
  }),
  beforeAutomationLaunch: referralLinkHook,

  /** referrals.notify_rewards: every minute, referrers whose free DMs have landed are told in-app (rewards.js). */
  jobs(ctx) {
    let running = false;
    return async function schedule() {
      if (running) return;
      running = true;
      try {
        await notifyReferralRewards(ctx);
      } catch (err) {
        reportError(err, { msg: 'referrals.reward_notify_failed', job: REWARD_NOTIFY_JOB });
      } finally {
        running = false;
      }
    };
  },
};
