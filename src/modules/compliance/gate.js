import { META_CHANNELS } from '../../contracts/compliance.js';
import { reportError } from '../../platform/log.js';
import { tenantId } from '../../tenancy.js';
import { hostOf, linkProblem, parseHttps } from '../links/rules.js';
import { checkContent, checkPublicReply, linksIn, withDisclosure } from './content.js';
import { sliceAccount, sliceCached } from './intake-cache.js';

/**
 * The rules, as a pure function of a snapshot of the world (PRD 4.3 to 4.12). evaluate() answers "may this go now?" and
 * evaluateCreation() answers "may this be created, and as what?". Both are pure so the edges can be tested exactly;
 * createGate() builds the snapshot.
 *
 * An answer is { allow, outcome, reason, retryAt? }. outcome 'queued' with a retryAt means "not yet": the job stays queued.
 */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const RESTORE_MS = 48 * HOUR;
const SLOW_MODE_MEDIA_GAP_MS = 2 * MINUTE;

/** Usage headers are only as good as the last call that carried one: with every call paused, nothing would ever refresh them. */
export const USAGE_STALE_MS = 5 * MINUTE;

/**
 * B-MSG-6: a business that passed Meta's release gates (PRD 4.15) and then stopped passing them with an account still connected
 * (ig-connect recordGates sets compliance_settings.gate_lost_at) has lost Meta access. Its automated sends are held with this
 * reason on every channel, released when the gates pass again, and dropped with META_ACCESS_DROPPED once held this long.
 */
export const META_ACCESS_HELD = 'paused.meta_access';
export const META_ACCESS_DROPPED = 'expired.meta_access';
export const META_ACCESS_HOLD_MS = 24 * HOUR;

const OK = Object.freeze({ allow: true, outcome: 'queued', reason: '' });
const deny = (outcome, reason, retryAt) => ({ allow: false, outcome, reason, ...(retryAt ? { retryAt } : {}) });

export function expiryReason(action) {
  if (action.kind === 'public_reply') return 'expired.public_reply';
  return action.kind === 'private_reply' ? 'expired.7d' : 'window.closed';
}

/** The kind of trigger behind a DM: the caller says, or its idempotency key begins with it. */
export function triggerOf(action, options = {}) {
  if (options.trigger) return options.trigger;
  const prefix = /^(story_reply|story_mention|mention|dm_keyword|dm_reply):/.exec(action.idempotencyKey)?.[1];
  return prefix === 'story_mention' ? 'mention' : prefix === 'dm_reply' ? 'dm_keyword' : prefix ?? '';
}

export function slowModeActive(rate, at) {
  if (!rate?.slowModeUntil || +rate.slowModeUntil <= at) return false;
  return !(rate.overrideAt && rate.startedAt && +rate.overrideAt >= +rate.startedAt);
}

/** The lowest multiplier that applies; they never stack (PRD 4.3). Restoring runs at 0.75 for 48h after slow mode ends. */
export function budgetMultiplier(state, at, limits) {
  const reduced = limits.reducedBudgetMultiplier;
  if (slowModeActive(state.rate, at) || state.scoreReviewNeeded || (state.breaker?.reducedUntil && +state.breaker.reducedUntil > at)) return reduced;
  const until = state.rate?.slowModeUntil ? +state.rate.slowModeUntil : 0;
  const overridden = state.rate?.overrideAt && state.rate?.startedAt && +state.rate.overrideAt >= +state.rate.startedAt;
  return until && !overridden && at >= until && at < until + RESTORE_MS ? 0.75 : 1;
}

/** The message as it will really be sent: with the seller's note, on automated DMs only (PRD 4.10). */
export function finalMessage(action, state) {
  const automated = action.purpose !== 'manual' && action.kind !== 'public_reply';
  // An approved template is sent as approved. An AI reply always carries the note (PRD 6.11), whatever the setting.
  if (!automated || action.message.template || (!state.disclosureEnabled && action.purpose !== 'ai_reply')) return action.message;
  return { ...action.message, text: withDisclosure(action.message.text) };
}

function contentProblem(action, state, message) {
  const [problem] = action.kind === 'public_reply'
    ? checkPublicReply(message.text)
    : checkContent({ text: message.text, buttonTitle: message.button?.title ?? '', url: message.button?.url ?? '', quickReplies: message.quickReplies ?? [], filled: true, ownDomain: state.ownDomain, ...(state.textBytes ? { maxBytes: state.textBytes } : {}) });
  if (problem) return problem.reason;
  const context = { whatsappNumber: state.whatsappNumber ?? '', blockedHosts: state.blockedHosts ?? new Map() };
  for (const url of [message.button?.url, ...linksIn(message.text)].filter(Boolean)) {
    const reason = linkProblem(url, context);
    if (reason) return reason;
  }
  return null;
}

/** thread.handoff or thread.owner_replied while that thread's automation is paused (PRD 4.7). A manual reply is not automation. */
const threadPause = (action, s, at) => (action.kind !== 'public_reply' && s.thread?.pausedUntil && +s.thread.pausedUntil > at && s.thread.pauseReason) || null;

/**
 * Every rule, at the moment of sending. Broadest stop first, so the log names the switch that actually stopped it.
 * s: { globalKill, tenantPaused, breakerBlocks, metaAccessLost, account, automation, optedOut, thread, rate, disclosureEnabled, lastAutomationDmAt, lastMediaDmAt, ... }
 */
export function evaluate(action, s, { at, limits, trigger = '' }) {
  const automated = action.purpose !== 'manual';
  const personal = automated && action.purpose !== 'optout_confirm';

  if (+action.expiresAt <= at) return deny('expired', expiryReason(action));

  if (s.globalKill) return deny('held', 'paused.global');
  if (s.tenantPaused) return deny('held', 'paused.tenant');
  if (!s.account?.token || s.account.status !== 'active') return deny('held', 'paused.reconnect');
  if (s.breakerBlocks) return deny('held', 'paused.breaker');
  // Meta access lost after go-live (B-MSG-6): an automated send waits for it to come back, a seller's own reply is refused.
  if (s.metaAccessLost) return automated ? deny('held', META_ACCESS_HELD) : deny('skipped', META_ACCESS_HELD);
  if (automated && s.automation?.state === 'paused') return deny('held', 'paused.automation');
  if (automated && s.automation?.state === 'archived') return deny('cancelled', 'cancelled.owner');

  if (personal && s.optedOut) return deny('skipped', 'optout');
  if (personal) {
    const paused = threadPause(action, s, at);
    if (paused) return deny('skipped', paused);
  }

  const lastUser = s.thread?.lastUserMessageAt ? +s.thread.lastUserMessageAt : null;
  if (action.purpose === 'followup') {
    const ourDm = s.lastAutomationDmAt ? +s.lastAutomationDmAt : null;
    if (!lastUser || !ourDm || lastUser <= ourDm) return deny('skipped', 'followup.no_response');
  }
  if (action.message.template) {
    // A message the business starts (PRD 6.12): only to someone who said yes, and then no window is needed.
    if (!s.optedIn) return deny('skipped', 'wa.no_optin');
  } else if (action.kind === 'dm' && (lastUser === null || at - lastUser >= limits.messagingWindowMs)) {
    return deny('skipped', trigger === 'mention' ? 'mention.no_window' : 'window.closed');
  }
  if (action.purpose === 'followup' && at < lastUser + limits.followupMinDelayMs) {
    return deny('queued', '', new Date(lastUser + limits.followupMinDelayMs));
  }

  const message = finalMessage(action, s);
  const problem = contentProblem(action, s, message);
  if (problem) return deny('failed', problem);

  const rate = s.rate;
  if (action.kind === 'public_reply') {
    if (slowModeActive(rate, at)) return deny('held', 'rate.slow_mode');
    if (rate?.otherPausedUntil && +rate.otherPausedUntil > at) return deny('queued', 'rate.usage_header', rate.otherPausedUntil);
    if (freshUsage(rate, at) >= 75) return deny('queued', 'rate.usage_header', new Date(at + USAGE_STALE_MS));
    return OK;
  }
  if (rate?.messagingPausedUntil && +rate.messagingPausedUntil > at) return deny('queued', 'rate.throttled', rate.messagingPausedUntil);
  if (slowModeActive(rate, at) && s.lastMediaDmAt && at - +s.lastMediaDmAt < SLOW_MODE_MEDIA_GAP_MS) {
    return deny('queued', 'rate.slow_mode', new Date(+s.lastMediaDmAt + SLOW_MODE_MEDIA_GAP_MS));
  }
  return OK;
}

/** The reads that stop when the usage header reaches 75% (PRD 4.3 row 75, plus a person's name: decision C-09). */
const STOP_AT_75 = Object.freeze(['insights', 'public_reply', 'media_list', 'person']);

const freshUsage = (rate, at) => (rate?.usageAt && at - +rate.usageAt <= USAGE_STALE_MS ? rate.usagePercent ?? 0 : 0);

/**
 * Whether a call that isn't a message may run (PRD 4.3). Rows 75 and 90 are the usage header; 80002 pauses everything here until the
 * regain time. Token refresh and subscribed_apps always run. A person's name ({first_name}, the inbox's username) is the lowest
 * priority read and stops at 75% with insights (decision C-09, 2026-12-05): the DM still goes, without the name, and the budget
 * left is kept for the comment-time reads every private reply needs.
 */
export function callAllowed(rate, callClass, at) {
  if (callClass === 'token_refresh' || callClass === 'subscribed_apps') return { allow: true, reason: '' };
  if (rate?.otherPausedUntil && +rate.otherPausedUntil > at) return { allow: false, reason: 'rate.usage_header', retryAt: rate.otherPausedUntil };
  const usage = freshUsage(rate, at);
  if (usage >= 90) return { allow: false, reason: 'rate.usage_header' };
  if (usage >= 75 && STOP_AT_75.includes(callClass)) return { allow: false, reason: 'rate.usage_header' };
  return { allow: true, reason: '' };
}

/**
 * The rules at job creation (PRD 4.6, 4.12): the blocklist and the thread here, caps in the same transaction as the insert.
 * Anything paused is still created, as held. A window is not checked here: it is a fact about the moment of sending.
 * Returns { terminal } with the answer, or { status, reason } to create the job as.
 */
export function evaluateCreation(action, s, { at, limits }) {
  const automated = action.purpose !== 'manual';
  const personal = automated && action.purpose !== 'optout_confirm';

  if (+action.expiresAt <= at) return { terminal: deny('expired', expiryReason(action)) };
  if (personal && s.optedOut) return { terminal: deny('skipped', 'optout') };
  if (personal) {
    const paused = threadPause(action, s, at);
    if (paused) return { terminal: deny('skipped', paused) };
  }
  if (automated && s.automation?.state === 'archived') return { terminal: deny('cancelled', 'cancelled.owner') };

  if (s.globalKill) return { status: 'held', reason: 'paused.global' };
  if (s.tenantPaused) return { status: 'held', reason: 'paused.tenant' };
  if (s.account && s.account.status !== 'active') return { status: 'held', reason: 'paused.reconnect' };
  if (s.breakerBlocks) return { status: 'held', reason: 'paused.breaker' };
  if (s.metaAccessLost) return automated ? { status: 'held', reason: META_ACCESS_HELD } : { terminal: deny('skipped', META_ACCESS_HELD) };
  if (automated && s.automation?.state === 'paused') return { status: 'held', reason: 'paused.automation' };
  if (action.kind === 'public_reply' && slowModeActive(s.rate, at)) return { status: 'held', reason: 'rate.slow_mode' };
  // PRD 4.3 keeps live automations sending in slow mode; it is an automation made since slow mode began that waits for review.
  if (slowModeActive(s.rate, at) && s.automation?.created_at && +new Date(s.automation.created_at) >= +new Date(s.rate.startedAt)) return { status: 'held', reason: 'held.review' };
  return { status: 'queued', reason: '' };
}

/** Builds the snapshot evaluate() reads. Switches come from a cache of at most COMPLIANCE_LIMITS.switchCacheMs (PRD 4.12). */
export function createGate({ db, repos, config, now, limits, channels }) {
  const switchCache = new Map();

  async function switches(channel) {
    const business = tenantId();
    const key = `${business}:${channel}`;
    const at = +now();
    const hit = switchCache.get(key);
    if (hit && at - hit.at < limits.switchCacheMs) return hit.value;
    const [row] = await db.query(
      `SELECT (SELECT engaged FROM platform_switches WHERE key = 'global_kill') AS global_kill, t.status AS tenant_status,
              s.paused, s.paused_by, s.pause_store, s.gate_passed_at, s.gate_lost_at, s.dry_run, s.disclosure_enabled, s.utm_enabled, s.cap_overrides, s.score_review_needed,
              b.state AS breaker_state, b.open_until, b.reduced_until, b.opened_at, b.updated_at AS breaker_updated_at, b.trip_reason
       FROM tenants t
       LEFT JOIN compliance_settings s ON s.tenant_id = t.id
       LEFT JOIN breakers b ON b.tenant_id = t.id AND b.channel = $2
       WHERE t.id = $1`,
      [business, channel],
    );
    const value = {
      globalKill: Boolean(row?.global_kill),
      tenantPaused: Boolean(row?.paused) || ['paused', 'suspended', 'closed', 'killed'].includes(row?.tenant_status),
      pausedBy: row?.paused_by ?? null,
      pauseStore: Boolean(row?.pause_store),
      dryRun: Boolean(row?.dry_run) || Boolean(config.dryRun),
      disclosureEnabled: Boolean(row?.disclosure_enabled),
      capOverrides: row?.cap_overrides ?? {},
      scoreReviewNeeded: Boolean(row?.score_review_needed),
      metaAccessLost: !row?.gate_passed_at && Boolean(row?.gate_lost_at),
      breaker: { state: row?.breaker_state ?? 'closed', openUntil: row?.open_until ?? null, reducedUntil: row?.reduced_until ?? null, openedAt: row?.opened_at ?? null, updatedAt: row?.breaker_updated_at ?? null, tripReason: row?.trip_reason ?? '' },
    };
    switchCache.set(key, { at, value });
    return value;
  }

  /** Call after this process changes a switch, so it doesn't wait out its own cache. */
  const invalidate = () => switchCache.clear();

  /** The business's Instagram account or Facebook Page with its token, as the repos read it (once per slice of intake). */
  const metaAccount = (channel, accountId) => sliceAccount(channel, accountId, () => (channel === 'facebook' ? repos.fbPages?.get(accountId) : repos.igAccounts?.get(accountId)));

  async function findAccount(action, known) {
    const registered = channels?.get(action.channel);
    if (registered) {
      try {
        const account = known ?? (await registered.account(action));
        return account ? { tokenVersion: null, ...account } : null;
      } catch (err) {
        reportError(err, { msg: 'compliance.account_unreadable', account: action.accountId });
        return { token: '', status: 'reconnect', tokenVersion: null };
      }
    }
    // A channel nobody registered has no account here, so nothing goes out on it.
    if (!META_CHANNELS.includes(action.channel)) return null;
    const facebook = action.channel === 'facebook';
    const repo = facebook ? repos.fbPages : repos.igAccounts;
    if (!known && repo?.forSending) {
      // The account and its status from one read of its row (it was read twice per send). A read that fails is retried below
      // the old way, where an unreadable account has no token and its status is read on its own.
      const found = await sliceCached(`account-for-sending:${action.channel}:${action.accountId}`, () => repo.forSending(action.accountId)).catch((err) => {
        reportError(err, { msg: 'compliance.account_unreadable', account: action.accountId });
        return undefined;
      });
      if (found === null) return null; // not this business's account
      if (found) return { ...found.account, status: found.status, tokenVersion: found.tokenVersion, tokenUpdatedAt: found.tokenUpdatedAt };
    }
    let account = known ?? null;
    if (!account) {
      try {
        account = await metaAccount(action.channel, action.accountId);
      } catch (err) {
        // A token that can no longer be decrypted is an account that needs reconnecting, never a crash in the send path.
        reportError(err, { msg: 'compliance.account_unreadable', account: action.accountId });
        account = { token: '' };
      }
    }
    const [row] = await sliceCached(`account-status:${action.channel}:${action.accountId}`, () => db.query(
      `SELECT status, token_version, token_updated_at FROM ${facebook ? 'fb_pages' : 'ig_accounts'} WHERE tenant_id = $1 AND ${facebook ? 'page_id' : 'ig_user_id'} = $2`,
      [tenantId(), action.accountId],
    ));
    if (!row) return null; // not this business's account
    return { ...(account ?? { token: '' }), status: row.status, tokenVersion: row.token_version, tokenUpdatedAt: row.token_updated_at };
  }

  const RATE_COLUMNS = ['messaging_paused_until', 'backoff_minutes', 'other_paused_until', 'usage_percent', 'usage_at', 'slow_mode_started_at', 'slow_mode_until', 'slow_mode_trigger', 'slow_mode_override_at', 'slow_mode_holds'];
  const AUTOMATION_COLUMNS = ['state', 'ends_at', 'dry_run', 'public_reply_enabled', 'keywords', 'match_mode', 'created_at'];

  const rateOf = (row) => ({
    messagingPausedUntil: row.messaging_paused_until,
    backoffMinutes: row.backoff_minutes,
    otherPausedUntil: row.other_paused_until,
    usagePercent: row.usage_percent,
    usageAt: row.usage_at,
    startedAt: row.slow_mode_started_at,
    slowModeUntil: row.slow_mode_until,
    slowModeTrigger: row.slow_mode_trigger,
    overrideAt: row.slow_mode_override_at,
    slowModeHolds: row.slow_mode_holds ?? {},
  });

  async function rateState(channel, accountId) {
    const [row] = await db.query('SELECT * FROM account_rate_state WHERE tenant_id = $1 AND channel = $2 AND account_id = $3', [tenantId(), channel, accountId]);
    return row ? rateOf(row) : null;
  }

  /**
   * The person (opt-out and thread), the account's rate state and the automation, as they are now: one statement where it was
   * three (each a transaction of its own, so three round trips and three business fences per send and per comment). Each part
   * reads the same rows as on its own: an empty subject has no person, no automation id no automation, and an id with no row
   * the 'missing' automation.
   */
  async function snapshot(channel, subject, accountId, automationId) {
    const [row] = await db.query(
      `SELECT ($3::text <> '' AND (SELECT 1 FROM opt_outs o WHERE o.tenant_id = $1 AND o.channel = $2 AND o.subject_hash = $3) IS NOT NULL) AS opted_out,
              t.last_user_message_at, t.automation_paused_until, t.pause_reason, t.id AS thread_id,
              r.account_id IS NOT NULL AS has_rate, ${RATE_COLUMNS.map((c) => `r.${c} AS r_${c}`).join(', ')},
              a.id IS NOT NULL AS has_automation, ${AUTOMATION_COLUMNS.map((c) => `a.${c} AS a_${c}`).join(', ')}
       FROM (SELECT 1) x
       LEFT JOIN inbox_threads t ON $3::text <> '' AND t.tenant_id = $1 AND t.channel = $2 AND t.subject_hash = $3
       LEFT JOIN account_rate_state r ON r.tenant_id = $1 AND r.channel = $2 AND r.account_id = $4
       LEFT JOIN automations a ON a.tenant_id = $1 AND a.id = $5::integer`,
      [tenantId(), channel, subject || '', accountId, automationId || null],
    );
    const part = (prefix, columns) => Object.fromEntries(columns.map((c) => [c, row[`${prefix}${c}`]]));
    return {
      optedOut: Boolean(row?.opted_out),
      thread: row?.thread_id ? { id: row.thread_id, lastUserMessageAt: row.last_user_message_at, pausedUntil: row.automation_paused_until, pauseReason: row.pause_reason } : null,
      rate: row?.has_rate ? rateOf(part('r_', RATE_COLUMNS)) : null,
      automation: !automationId ? null : row?.has_automation ? part('a_', AUTOMATION_COLUMNS) : { state: 'missing' },
    };
  }

  async function lastDmAt(channel, subject, automationId) {
    if (!subject) return null;
    const [row] = await db.query(
      `SELECT max(sent_at) AS at FROM outbound_jobs WHERE tenant_id = $1 AND channel = $2 AND subject_hash = $3 AND status IN ('sent', 'sent_fallback')
         AND ($4::integer IS NULL OR automation_id = $4) AND purpose <> 'followup'`,
      [tenantId(), channel, subject, automationId ?? null],
    );
    return row?.at ?? null;
  }

  async function lastOnMedia(action) {
    const [row] = await db.query(
      `SELECT max(sent_at) AS at FROM outbound_jobs WHERE tenant_id = $1 AND channel = $2 AND media_id = $3 AND kind <> 'public_reply' AND status IN ('sent', 'sent_fallback')`,
      [tenantId(), action.channel, action.mediaId],
    );
    return row?.at ?? null;
  }

  /**
   * The blocklist rows for these links' hosts and every domain above them, read at each send (PRD 4.11): a host blocked a moment ago is
   * blocked now, in every process. The host column is the primary key, so this is a few index lookups, not the whole list.
   */
  async function hostBlocklist(urls) {
    const hosts = new Set();
    for (const url of urls) {
      const parsed = parseHttps(url);
      if (!parsed) continue;
      const labels = hostOf(parsed).split('.');
      for (let i = 0; i < labels.length; i++) hosts.add(labels.slice(i).join('.'));
    }
    if (!hosts.size) return new Map();
    const rows = await db.query('SELECT host, category FROM link_blocked_hosts WHERE host = ANY($1)', [[...hosts]]);
    return new Map(rows.map((r) => [r.host, r.category]));
  }

  /** Everything evaluate() needs for this action. Reads only. */
  async function load(action, { subject = '', account: known, needsLinks = true } = {}) {
    const at = +now();
    const sw = await switches(action.channel);
    const breakerBlocks = sw.breaker.state !== 'closed';
    const account = await findAccount(action, known);
    const { rate, automation, ...person } = await snapshot(action.channel, subject, action.accountId, action.automationId);
    const state = { ...sw, breakerBlocks, account, ...person, rate, automation, ownDomain: config.platformDomain ?? '' };
    const registered = channels?.get(action.channel);
    if (registered) {
      // A registered channel's messages are held to its own byte limit (WhatsApp 4,096), not Instagram's.
      if (registered.textBytes) state.textBytes = registered.textBytes;
      const known = (await registered.windowState({ action, subject, thread: person.thread })) ?? {};
      state.optedIn = known.optedIn === true;
      if (known.lastUserMessageAt !== undefined) state.thread = { id: null, pausedUntil: null, pauseReason: '', ...person.thread, lastUserMessageAt: known.lastUserMessageAt };
    }
    state.dryRun = sw.dryRun || Boolean(automation?.dry_run);
    state.isTest = action.isTest;
    if (action.purpose === 'followup') state.lastAutomationDmAt = await lastDmAt(action.channel, subject, action.automationId);
    if (slowModeActive(rate, at) && action.mediaId) state.lastMediaDmAt = await lastOnMedia(action);
    const links = needsLinks ? [action.message.button?.url, ...linksIn(action.message.text)].filter(Boolean) : [];
    if (links.length) {
      state.blockedHosts = await hostBlocklist(links);
      const settings = await repos.settings?.getAll?.();
      state.whatsappNumber = settings?.support_whatsapp ?? '';
    }
    return state;
  }

  /**
   * Why nothing may go out on this channel right now, or '': the kill switch, then the business's own pause, then (with
   * { breaker: true }) the breaker. For a sender that is not a job of this queue (ctx.shopperMessages on WhatsApp): it asks with
   * { breaker: true } and, past the breaker's wait, can take its probe through compliance.takeBreakerProbe, so the breaker still closes.
   */
  async function sendingPaused(channel, { breaker = false } = {}) {
    const sw = await switches(channel);
    if (sw.globalKill) return 'paused.global';
    if (sw.tenantPaused) return 'paused.tenant';
    return breaker && sw.breaker.state !== 'closed' ? 'paused.breaker' : '';
  }

  return { load, findAccount, metaAccount, invalidate, rateState, switches, sendingPaused };
}
