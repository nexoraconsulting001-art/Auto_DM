import { useQuery } from '@tanstack/react-query';
import { Banner, PageHeader, Panel, Stat } from '../../design/index.jsx';
import { CopyButton } from '../../components/copy.jsx';
import { api } from '../../lib/api/index.js';
import { formatDate, formatPaise } from '../../lib/format.js';
import { Screen } from '../catalog/shared/ui.jsx';
import '../billing/billing.css';

const STATE_WORDS = { pending: 'Waiting', credited: 'Credited', blocked: 'Not counted' };
const STAGE_WORDS = { signed_up: 'Signed up', connected: 'Connected Instagram', active: 'Active', rewarded: 'Rewarded' };
const STAGES = Object.keys(STAGE_WORDS);
/** A number as people in India write it: 10,000 and 1,00,000. */
const count = (n) => Number(n ?? 0).toLocaleString('en-IN');
const monthsText = (months) => (months === 1 ? 'this month' : months === 2 ? 'this month and the next' : `this month and the next ${months - 1}`);

/** What one referral has reached, and when. Nothing of the referred business is ever sent to this page. */
function stageText(referral, afterDms) {
  if (referral.stage === 'rewarded') return `${count(referral.dms)} free DMs on ${formatDate(referral.rewardedAt)}`;
  if (referral.stage === 'active') return `Sent their first ${afterDms ? `${count(afterDms)} ` : ''}DMs on ${formatDate(referral.activeAt)}`;
  if (referral.stage === 'connected') return `Connected on ${formatDate(referral.connectedAt)}`;
  return `Signed up on ${formatDate(referral.signedUpAt)}`;
}

export default function ReferralsPage() {
  const referrals = useQuery({ queryKey: ['referrals'], queryFn: () => api.referrals.get() });
  return (
    <div className="p7-stack">
      <PageHeader eyebrow="Grow" title="Refer a seller" />
      <Screen query={referrals} label="Loading your referral link" errorTitle="We couldn’t load your referral link">
        {(data) => {
          const dmReward = data.dmReward?.on ? data.dmReward : null;
          const stages = data.stages ?? {};
          const list = data.referrals ?? [];
          return (
            <>
              <Panel title="Your link">
                {dmReward && <p data-testid="referral-dm-offer">Invite a seller. When they connect Instagram and send their first {count(dmReward.afterDms)} DMs, you get {count(dmReward.dms)} free DMs.</p>}
                <p className="p7-code" data-testid="referral-link">{data.link}</p>
                <div className="p7-row"><CopyButton text={data.link} label="Copy link" /><span className="p7-meta">Code {data.code}</span></div>
                {dmReward && (
                  <p className="p7-meta">You can use the free DMs until the end of {monthsText(dmReward.months)}: what you don't use this month carries over, then they expire. Once for each seller, for up to {dmReward.monthlyCap} sellers a month.</p>
                )}
                <p className="p7-meta">When a seller you invite signs up and pays, you also earn {formatPaise(data.rewardPaise)} in credit.</p>
                <p className="p7-meta">Share it in a message or your bio. It is never put inside a DM to your buyers.</p>
              </Panel>
              <Panel title="How it is going">
                <div className="p7-row">
                  {STAGES.map((stage) => <Stat key={stage} value={stages[stage] ?? 0} label={stage === 'active' && data.dmReward?.afterDms ? `Active (${count(data.dmReward.afterDms)} DMs)` : STAGE_WORDS[stage]} />)}
                  <Stat value={count(data.rewardedDms)} label="Free DMs earned" />
                </div>
                <div className="p7-row">
                  {Object.entries(data.counts).map(([state, n]) => <Stat key={state} value={n} label={STATE_WORDS[state] ?? state} />)}
                  <Stat value={formatPaise(data.creditedPaise)} label="Credited so far" />
                </div>
                {list.length > 0 ? (
                  <ul className="p7-list" aria-label="Your referrals">
                    {list.map((referral, i) => (
                      <li key={`${referral.signedUpAt}-${i}`} className="p7-item" data-testid="referral-row">
                        <span className="grow"><strong>{STAGE_WORDS[referral.stage] ?? referral.stage}</strong><span className="p7-meta">{stageText(referral, data.dmReward?.afterDms)}</span></span>
                      </li>
                    ))}
                  </ul>
                ) : (
                  Object.values(data.counts).every((n) => n === 0) && <Banner tone="info">Nobody has used your link yet.</Banner>
                )}
              </Panel>
            </>
          );
        }}
      </Screen>
    </div>
  );
}
