/**
 * The parts Stryker mutation testing is split into, for .github/workflows/stryker.yml, and the shards (one GitHub job
 * each) every part is cut into so each job finishes well inside the runner's time limit. A part mutates a few source
 * files and runs only the test files that exercise them. Four areas: money, auth (sign-in), tenancy (business
 * separation) and meta (Meta compliance).
 *
 *   node tools/stryker/parts.mjs check [filter]   checks every part (files exist, tests found) and prints its size:
 *                                                 mutants, test time, estimated minutes and its shards
 *   node tools/stryker/parts.mjs matrix [filter]  the workflow's matrix as JSON, one entry per shard; in GitHub Actions
 *                                                 also written to GITHUB_OUTPUT as `matrix`
 * filter: comma-separated areas, part ids or (matrix only) shard ids. Both commands count mutants with Stryker's own instrumenter: the
 * workflow installs it (STRYKER_HOME); locally it is the project's dev dependency.
 *
 * tools/stryker/stryker.config.mjs reads one part (STRYKER_PART) through resolvePart(), and a shard's source lines
 * from STRYKER_MUTATE.
 *
 * Tests: a path ending in "/" means every *.test.js under that folder; anything else is one test file. Every entry
 * must match at least one file, so a moved or renamed test fails `check` instead of silently dropping out.
 *
 * Sizing: Stryker runs each test file of a part once with coverage (the dry run), then, for every mutant, the test
 * files that reached it, a whole file at a time (the tap runner has no smaller unit). So a job's time is the dry run
 * plus mutants x test time, not the dry run alone: a part of 1,700 mutants whose files take 8 minutes needs days of
 * runner time, however short its dry run. estimateMinutes() is that model; planShards() cuts a part into as many
 * line ranges as it needs to keep every shard under SHARD_BUDGET_MIN.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export const AREAS = {
  money: 'Payments, billing, refunds, usage and balances, referrals',
  auth: 'Sign-in, sessions, team and invites',
  tenancy: 'Business separation: tenant context, database access, entitlement flags',
  meta: 'Meta compliance: send rules, gates, budgets, Instagram token rules',
};

/**
 * The time model, calibrated on run 47271371824 (6fab0f7), the first whose parts finished: tenancy-entitlements,
 * 207 mutants over test files of 89 s (tools/ci-timings.json), took 27 minutes of mutation on 4 runner processes;
 * money-referrals, 175 mutants over 44 s, took 10. That is 0.30-0.34 of a full pass over the part's test files per
 * mutant (Stryker runs only the files that reached the mutant and stops a file list at the first failure).
 * The budget leaves the job's limit (the workflow's timeout-minutes, 350) about 45% for a part whose mutants cost more
 * than the calibration said; the workflow also stops Stryker at its own time limit and keeps what it finished.
 */
export const SIZING = {
  mutantFactor: 0.35,
  runnerCpus: 4,
  setupMinutes: 4,
  budgetMinutes: 240,
};
export const SHARD_BUDGET_MIN = SIZING.budgetMinutes;
/** A shard's id: its part's id, then its number and the part's shard count (money-usage-2of3). */
const SHARD_ID = /-\d+of\d+$/;
/** How far (a share of one shard) a cut may move from its ideal line to cross fewer mutants. */
const CUT_SLACK = 0.25;

const BILLING_TESTS = [
  'test/p7/billing/',
  'test/p7/spec-p7/billing.test.js',
  'test/p7/console-billing/',
  'test/attack/final/money-billing.test.js',
  'test/final/money/addon-paging.test.js',
  'test/final/money/addon-window.test.js',
  'test/final/money/addons.test.js',
  'test/final/money/billing-reconcile.test.js',
  'test/final/money/launch-offer-hold.test.js',
  'test/final/money/plan-change.test.js',
  'test/final/money/statement-balance-once.test.js',
  'test/final/money/subscription-end-items.test.js',
];

const SEND_TESTS = [
  'test/p1/compliance/',
  'test/p1/contract/compliance-send.test.js',
  'test/attack/final/compliance.test.js',
  'test/attack/final/compliance-same-cause.test.js',
  'test/final/compliance/send-gate.test.js',
  'test/p1/spec-p1/private-replies.test.js',
  'test/p1/spec-p1/public-replies.test.js',
  'test/p1/spec-p1/windows.test.js',
  'test/p1/spec-p1/caps.test.js',
];

export const PARTS = [
  // money
  {
    id: 'money-payments-core',
    mutate: ['src/modules/payments/service.js', 'src/modules/payments/buyer.js', 'src/modules/payments/util.js', 'src/modules/payments/index.js'],
    tests: [
      'test/p4/payments/',
      'test/p4/spec-p4/payments.test.js',
      'test/final/money/charge-at-purchase.test.js',
      'test/final/money/checkout-door.test.js',
      'test/final/money/checkout-payments-feature.test.js',
      'test/final/money/cod-courier-gap.test.js',
      'test/final/money/cod-courier-balance.test.js',
      'test/final/money/fee-unknown.test.js',
      'test/final/money/fee-zero.test.js',
      'test/final/money/managed-transfer.test.js',
      'test/final/money/reversal-reported.test.js',
      'test/final/money/zero-total-order.test.js',
      'test/final/buyer/pay-client.test.js',
      'test/final/commerce/pay-wiring.test.js',
      'test/p4/buyer-ui/pay-script.test.js',
      'test/attack/final/money.test.js',
    ],
  },
  {
    id: 'money-payments-ledger',
    mutate: ['src/modules/payments/balance.js', 'src/modules/payments/statement.js', 'src/modules/payments/reconcile.js', 'src/modules/payments/settings.js', 'src/modules/payments/webhooks.js'],
    tests: [
      'test/p4/payments/',
      'test/final/money/seller-balance.test.js',
      'test/final/money/cod-courier-balance.test.js',
      'test/final/money/reversal-reported.test.js',
      'test/final/money/statement-balance-once.test.js',
      'test/final/money/statement-monthly-shipping.test.js',
      'test/final/money/part-advance-credit.test.js',
      'test/final/money/part-advance-late-credit.test.js',
      'test/p7/metering/statements.test.js',
      'test/p0/api-contract/console-money.test.js',
      'test/attack/final/money.test.js',
      'test/attack/final/money-rca.test.js',
    ],
  },
  { id: 'money-billing-service', mutate: ['src/modules/billing/service.js'], tests: BILLING_TESTS },
  {
    id: 'money-billing-rest',
    mutate: ['src/modules/billing/money.js', 'src/modules/billing/platform.js', 'src/modules/billing/reconcile.js', 'src/modules/billing/statements.js', 'src/modules/billing/webhooks.js', 'src/modules/billing/files.js', 'src/modules/billing/index.js'],
    tests: BILLING_TESTS,
  },
  {
    id: 'money-refunds',
    mutate: ['src/modules/refunds/service.js', 'src/modules/refunds/index.js'],
    tests: [
      'test/p4/payments/refunds.test.js',
      'test/p4/payments/refund-rules.test.js',
      'test/p4/payments/reconcile.test.js',
      'test/p4/spec-p4/refunds-orders.test.js',
      'test/final/money/own-account-refund.test.js',
      'test/final/money/refund-reauth.test.js',
      'test/final/money/refund-once.test.js',
      'test/final/money/refund-reversal.test.js',
      'test/final/money/refund-sweep.test.js',
      'test/final/money/reversal-reported.test.js',
      'test/final/auth/refund-reauth.test.js',
      'test/final/seller-ui/refund-fresh.test.js',
    ],
  },
  {
    id: 'money-referrals',
    mutate: ['src/modules/referrals/service.js', 'src/modules/referrals/repo.js', 'src/modules/referrals/index.js'],
    tests: ['test/p4/engagement/referrals.test.js', 'test/p7/signup-plans/referrals.test.js', 'test/final/money/referral-credit.test.js', 'test/p7/contract/contracts.test.js'],
  },
  {
    id: 'money-usage',
    mutate: ['src/modules/usage/*.js'],
    tests: [
      'test/p7/metering/',
      'test/p7/spec-p7/usage.test.js',
      'test/final/money/pass-through-billing.test.js',
      'test/final/money/pass-through-bills.test.js',
      'test/final/money/statement-balance-once.test.js',
      'test/p7/ai-replies/flow.test.js',
    ],
  },
  // auth
  {
    id: 'auth-core',
    mutate: ['src/auth.js', 'src/repos/sessions.js', 'src/modules/accounts/session.js', 'src/modules/accounts/tokens.js', 'src/modules/accounts/codes.js', 'src/modules/accounts/reauth.js'],
    tests: [
      'test/p0/admin-api/auth.test.js',
      'test/p0/backend-gaps/roles.test.js',
      'test/p0/backend-gaps/bearer.test.js',
      'test/final/auth/',
      'test/attack/final/auth.test.js',
      'test/attack/final/auth-platform.test.js',
      'test/attack/final/auth-shopper.test.js',
      'test/p5/accounts/sessions.test.js',
      'test/p5/spec-p5/sessions.test.js',
      'test/p5/spec-p5/reauth.test.js',
      'test/p5/spec-p5/signin-codes.test.js',
      'test/p6/shopper-api/sessions.test.js',
      'test/final/seller-ui/fresh-reauth.test.js',
      'test/final/seller-ui/lock-sign-out.test.js',
    ],
  },
  {
    id: 'auth-signin',
    mutate: [
      'src/modules/accounts/sign-in.js',
      'src/modules/accounts/web.js',
      'src/modules/accounts/google-web.js',
      'src/modules/accounts/link.js',
      'src/modules/accounts/review-login.js',
      'src/modules/accounts/devices.js',
      'src/modules/accounts/shared.js',
      'src/modules/accounts/index.js',
      'src/modules/api-auth/index.js',
    ],
    tests: [
      'test/p5/accounts/sign-in.test.js',
      'test/p5/accounts/sign-in-rules.test.js',
      'test/p5/accounts/browser.test.js',
      'test/p5/accounts/google-web-state.test.js',
      'test/p5/console-accounts/signin.test.js',
      'test/p5/contract/sign-in-adapters.test.js',
      'test/p4/spec-p4/signin.test.js',
      'test/p4/shoppers/signin.test.js',
      'test/p6/shopper-api/sign-in.test.js',
      'test/p7/platform-ops/signin.test.js',
      'test/p1/contract/login.test.js',
      'test/p1/review-slice/review-login.test.js',
      'test/p4/db-login/',
      'test/final/auth/e2e-password-login.test.js',
      'test/final/auth/corner.test.js',
      'test/final/auth/shopper-apple.test.js',
      'test/attack/final/auth.test.js',
    ],
  },
  {
    id: 'auth-team',
    mutate: ['src/modules/team/index.js', 'src/modules/team/invites.js', 'src/modules/accounts/people.js'],
    tests: [
      'test/p5/accounts/team.test.js',
      'test/p5/accounts/people.test.js',
      'test/p5/accounts/team-rules.test.js',
      'test/p5/accounts/invite-rules.test.js',
      'test/p5/accounts/invite-accept.test.js',
      'test/p5/accounts/roles.test.js',
      'test/p5/spec-p5/roles.test.js',
      'test/final/auth/team-scope.test.js',
      'test/p0/foundation-gaps/membership.test.js',
    ],
  },
  // tenancy
  {
    id: 'tenancy-core',
    mutate: ['src/tenancy.js', 'src/db/index.js'],
    tests: [
      'test/tenancy.test.js',
      'test/p0/spec-p0/tenancy.test.js',
      'test/p5/spec-p5/tenancy.test.js',
      'test/p0/foundation-gaps/rls.test.js',
      'test/p0/admin-api/isolation.test.js',
      'test/p0/backend-gaps/runtime-db.test.js',
      'test/final/tenancy/',
      'test/attack/final/tenancy.test.js',
      'test/attack/final/tenancy-domains.test.js',
      'test/p4/db-login/',
    ],
  },
  {
    id: 'tenancy-entitlements',
    mutate: ['src/modules/entitlements/*.js'],
    tests: [
      'test/p0/backend-gaps/entitlements.test.js',
      'test/p0/backend-gaps/module-registry.test.js',
      'test/p7/signup-plans/plans.test.js',
      'test/final/money/plan-change.test.js',
      'test/p4/db-login/module-order.test.js',
    ],
  },
  // meta
  { id: 'meta-send', mutate: ['src/modules/compliance/send.js'], tests: SEND_TESTS },
  {
    id: 'meta-inbound',
    mutate: ['src/modules/compliance/inbound.js', 'src/modules/compliance/intake.js', 'src/modules/compliance/words.js', 'src/modules/compliance/channels.js'],
    tests: [
      'test/p1/compliance/content.test.js',
      'test/p1/compliance/inbound.test.js',
      'test/p1/compliance/intake.test.js',
      'test/p1/compliance/sim.test.js',
      'test/p1/spec-p1/intake.test.js',
      'test/p1/spec-p1/optout.test.js',
      'test/p1/spec-p1/inbox.test.js',
      'test/final/compliance/whatsapp-keywords.test.js',
      'test/final/compliance/whatsapp-optout.test.js',
      'test/final/compliance/webhook-size.test.js',
      'test/final/compliance/retention.test.js',
      'test/attack/final/compliance.test.js',
      'test/p0/simulators/meta-webhooks.test.js',
    ],
  },
  {
    id: 'meta-gates',
    mutate: ['src/modules/compliance/gate.js', 'src/modules/compliance/breaker.js', 'src/modules/compliance/budgets.js', 'src/modules/compliance/slow-mode.js'],
    tests: [
      'test/p1/compliance/gate.test.js',
      'test/p1/compliance/breaker.test.js',
      'test/p1/compliance/pause.test.js',
      'test/p1/compliance/queue.test.js',
      'test/p1/spec-p1/budgets.test.js',
      'test/p1/spec-p1/pauses-breakers.test.js',
      'test/p1/spec-p1/pauses.test.js',
      'test/p1/spec-p1/pauses-switches.test.js',
      'test/p1/spec-p1/caps.test.js',
      'test/p1/spec-p1/privacy-gates.test.js',
      'test/p2/contract/slow-mode.test.js',
      'test/p2/reach-guard/reach-guard.test.js',
      'test/final/compliance/gates-launch.test.js',
      'test/final/compliance/send-gate.test.js',
      'test/attack/final/compliance-same-cause.test.js',
    ],
  },
  {
    id: 'meta-compliance-rest',
    mutate: ['src/modules/compliance/api.js', 'src/modules/compliance/content.js', 'src/modules/compliance/repo.js', 'src/modules/compliance/platform-routes.js', 'src/modules/compliance/index.js'],
    tests: [
      'test/p1/compliance/api.test.js',
      'test/p1/compliance/content.test.js',
      'test/p1/compliance/meta-access.test.js',
      'test/p1/compliance/public-replies.test.js',
      'test/p1/spec-p1/content.test.js',
      'test/p1/contract/contracts.test.js',
      'test/p2/console/figures.test.js',
      'test/final/compliance/content-links.test.js',
      'test/final/compliance/ice-breaker-links.test.js',
      'test/final/compliance/retention.test.js',
      'test/attack/final/compliance.test.js',
    ],
  },
  {
    id: 'meta-ig-tokens',
    mutate: ['src/modules/ig-connect/tokens.js', 'src/modules/ig-connect/rules.js', 'src/modules/ig-connect/gates.js', 'src/modules/ig-connect/callbacks.js'],
    tests: [
      'test/p1/review-slice/',
      'test/p1/spec-p1/tokens.test.js',
      'test/p0/backend-gaps/ig-tokens.test.js',
      'test/p0/simulators/meta-oauth.test.js',
      'test/final/auth/ig-connect-binding.test.js',
      'test/final/seller-ui/token-loss-notify.test.js',
    ],
  },
];

const areaOf = (id) => id.split('-')[0];

function walk(rel) {
  const dir = path.join(root, rel);
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const child = `${rel.replace(/\/$/, '')}/${entry.name}`;
    if (entry.isDirectory()) return walk(child);
    return entry.isFile() ? [child] : [];
  });
}

/** The files one mutate entry names: a file, a file with a line range, or "dir/*.js". */
export function mutateFiles(entry) {
  const file = entry.replace(/:\d+-\d+$/, '');
  if (file.endsWith('/*.js')) {
    const dir = file.slice(0, -'/*.js'.length);
    return walk(dir).filter((f) => f.endsWith('.js') && path.posix.dirname(f) === dir);
  }
  return fs.existsSync(path.join(root, file)) ? [file] : [];
}

/** One part, checked: { id, area, mutate, testFiles }. Throws when a source file or a test entry matches nothing. */
export function resolvePart(id) {
  const part = PARTS.find((p) => p.id === id);
  if (!part) throw new Error(`No Stryker part "${id}". Parts: ${PARTS.map((p) => p.id).join(', ')}`);
  const area = areaOf(part.id);
  if (!AREAS[area]) throw new Error(`Part ${part.id} has no known area (${Object.keys(AREAS).join(', ')})`);
  for (const entry of part.mutate) if (!mutateFiles(entry).length) throw new Error(`Part ${part.id}: no source file for ${entry}`);
  const testFiles = new Set();
  for (const entry of part.tests) {
    const found = entry.endsWith('/') ? walk(entry).filter((f) => f.endsWith('.test.js')) : fs.existsSync(path.join(root, entry)) ? [entry] : [];
    if (!found.length) throw new Error(`Part ${part.id}: no test file for ${entry}`);
    for (const f of found) testFiles.add(f);
  }
  return { id: part.id, area, mutate: [...part.mutate], testFiles: [...testFiles].sort() };
}

/** The parts a filter picks: comma-separated areas or part ids; empty picks all. */
export function selectParts(filter = '') {
  const wanted = String(filter).split(',').map((s) => s.trim()).filter(Boolean);
  for (const w of wanted) if (!AREAS[w] && !PARTS.some((p) => p.id === w)) throw new Error(`"${w}" is neither an area (${Object.keys(AREAS).join(', ')}) nor a part id`);
  return PARTS.filter((p) => !wanted.length || wanted.includes(p.id) || wanted.includes(areaOf(p.id))).map((p) => resolvePart(p.id));
}


/** Seconds the files took in CI (tools/ci-timings.json); files with no time count as the median. */
export function testSeconds(files, timings = readTimings()) {
  const known = Object.values(timings).sort((a, b) => a - b);
  const median = known.length ? known[known.length >> 1] : 20_000;
  return Math.round(files.reduce((sum, f) => sum + (timings[f] ?? median), 0) / 1000);
}

function readTimings() {
  try {
    return JSON.parse(fs.readFileSync(path.join(root, 'tools', 'ci-timings.json'), 'utf8'));
  } catch {
    return {}; // no timings: every file counts as the fallback
  }
}

/** Minutes one job of `mutants` mutants takes when the part's test files run for `testSec` seconds. */
export function estimateMinutes(mutants, testSec, sizing = SIZING) {
  const perMutant = (sizing.mutantFactor * testSec) / sizing.runnerCpus / 60;
  return sizing.setupMinutes + testSec / 60 + mutants * perMutant;
}

/**
 * Cuts one part into shards of at most sizing.budgetMinutes each.
 * segments: the part's source, in mutate order: [{ file, from, to, whole, spans: [[startLine, endLine], ...] }], one
 * per mutate entry and file, `spans` the lines of each mutant Stryker makes there (whole: the entry named the file
 * without a line range). Returns { shards: [{ id, mutate, mutants, minutes }], mutants, lost }.
 *
 * Stryker's line ranges take a mutant only when it lies wholly inside one, so a cut is placed where the fewest mutants
 * cross it (a mutant that spans the cut, such as the body of a function around both sides, is tested by no shard);
 * `lost` counts them. A cut moves at most CUT_SLACK of a shard from its ideal place to find such a line, and no
 * shard gets more than 1 + CUT_SLACK shares, so planning CUT_SLACK under the budget keeps every shard inside it.
 */
export function planShards(partId, segments, testSec, sizing = SIZING) {
  const total = segments.reduce((n, s) => n + s.spans.length, 0);
  const room = sizing.budgetMinutes - estimateMinutes(0, testSec, sizing);
  const perMutant = estimateMinutes(1, testSec, sizing) - estimateMinutes(0, testSec, sizing);
  if (room < perMutant * sizing.runnerCpus) {
    throw new Error(`Part ${partId}: its dry run alone (${(sizing.budgetMinutes - room).toFixed(0)} min) leaves no room in a ${sizing.budgetMinutes}-minute job; give it fewer or faster test files`);
  }
  // A cut may land a quarter of a shard late, so shards are planned that much under the budget.
  const count = Math.max(1, Math.ceil((total * perMutant * (1 + CUT_SLACK)) / room));
  const target = total / count;
  const shards = [];
  let mutate = [];
  let inShard = 0;
  let assigned = 0;
  let lost = 0;
  const close = () => {
    if (!mutate.length) return;
    shards.push({ mutate, mutants: inShard });
    mutate = [];
    inShard = 0;
  };
  const entry = (seg, from, to) => (seg.whole && from === seg.from && to === seg.to ? seg.file : `${seg.file}:${from}-${to}`);

  for (const seg of segments) {
    let from = seg.from;
    for (;;) {
      const spans = seg.spans.filter(([s]) => s >= from);
      const goal = (shards.length + 1) * target;
      const cap = target * (1 + CUT_SLACK) - inShard;
      if (shards.length >= count - 1 || (assigned + spans.length <= goal + target * 0.05 && spans.length <= cap)) {
        if (spans.length || (seg.whole && from === seg.from)) mutate.push(entry(seg, from, seg.to));
        inShard += spans.length;
        assigned += spans.length;
        break;
      }
      // A shard that is already full (the last cut came late) closes here; an empty one takes a whole share.
      if (goal - assigned < target * 0.05 && mutate.length) {
        close();
        continue;
      }
      const need = Math.max(goal - assigned, target * 0.05);
      // For every cut line L (the shard takes from..L-1): mutants wholly before it, and mutants across it.
      const endsBefore = new Array(seg.to - from + 2).fill(0);
      const startsBefore = new Array(seg.to - from + 2).fill(0);
      for (const [s, e] of spans) {
        startsBefore[s - from + 1]++;
        endsBefore[e - from + 1]++;
      }
      let best = null;
      for (let i = 1, started = 0, ended = 0; from + i <= seg.to; i++) {
        started += startsBefore[i];
        ended += endsBefore[i];
        const take = ended;
        const across = started - ended;
        const off = Math.abs(take - need);
        const fits = take <= cap;
        const candidate = { at: from + i, take, across, off, fits, near: fits && off <= target * CUT_SLACK };
        const better = !best
          || (candidate.near !== best.near ? candidate.near
            : candidate.near ? across < best.across || (across === best.across && off < best.off)
              : candidate.fits !== best.fits ? candidate.fits : off < best.off);
        if (better) best = candidate;
      }
      if (!best || best.take === 0) {
        // No line in this file ends a mutant before the cut: close the shard there, or (an empty shard) take the rest.
        if (best && mutate.length) {
          close();
          continue;
        }
        mutate.push(entry(seg, from, seg.to));
        inShard += spans.length;
        assigned += spans.length;
        break;
      }
      mutate.push(`${seg.file}:${from}-${best.at - 1}`);
      inShard += best.take;
      assigned += best.take + best.across;
      lost += best.across;
      close();
      from = best.at;
    }
  }
  close();
  const n = shards.length;
  return {
    mutants: total,
    lost,
    shards: shards.map((s, i) => ({ id: n === 1 ? partId : `${partId}-${String(i + 1).padStart(String(n).length, '0')}of${n}`, ...s, minutes: Math.round(estimateMinutes(s.mutants, testSec, sizing)) })),
  };
}

/** Stryker's instrumenter (the version the workflow installs in STRYKER_HOME, else the project's dev dependency). */
async function loadInstrumenter() {
  for (const home of [process.env.STRYKER_HOME, root].filter(Boolean)) {
    try {
      const entry = createRequire(path.join(home, 'package.json')).resolve('@stryker-mutator/instrumenter');
      return (await import(pathToFileURL(entry).href)).Instrumenter;
    } catch {
      /* not installed there */
    }
  }
  throw new Error('Stryker\'s instrumenter is not installed: npm install, or set STRYKER_HOME to a folder with @stryker-mutator/instrumenter');
}

/** The segments planShards() takes, for one resolved part: each mutate entry's files with the lines of their mutants. */
export async function partSegments(part) {
  const Instrumenter = await loadInstrumenter();
  const quiet = { debug() {}, info() {}, trace() {}, warn: console.warn, error: console.error, isDebugEnabled: () => false, isTraceEnabled: () => false, isInfoEnabled: () => false };
  const segments = [];
  for (const entry of part.mutate) {
    const range = /:(\d+)-(\d+)$/.exec(entry);
    for (const file of mutateFiles(entry)) {
      const content = fs.readFileSync(path.join(root, file), 'utf8');
      const last = content.split('\n').length;
      const from = range ? Number(range[1]) : 1;
      const to = range ? Math.min(Number(range[2]), last) : last;
      const { mutants } = await new Instrumenter(quiet).instrument([{ name: path.join(root, file), mutate: true, content }], { plugins: null, excludedMutations: [], ignorers: [] });
      const spans = mutants
        .filter((m) => !m.status)
        .map((m) => [m.location.start.line + 1, m.location.end.line + 1])
        .filter(([s, e]) => s >= from && e <= to)
        .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
      segments.push({ file, from, to, whole: !range, spans });
    }
  }
  return segments;
}

/** Every selected part with its shards: [{ ...part, testSec, plan }]. */
export async function planParts(filter = '') {
  const timings = readTimings();
  const out = [];
  for (const part of selectParts(filter)) {
    const testSec = testSeconds(part.testFiles, timings);
    out.push({ ...part, testSec, plan: planShards(part.id, await partSegments(part), testSec) });
  }
  return out;
}

if (import.meta.url === `file://${process.argv[1]?.startsWith('/') ? '' : '/'}${path.resolve(process.argv[1] ?? '').replaceAll('\\', '/')}`) {
  const [command = 'check', filter = ''] = process.argv.slice(2);
  try {
    if (command === 'matrix') {
      // A shard id (money-usage-2of3) picks that shard alone, to run one again.
      const wanted = filter.split(',').map((w) => w.trim()).filter(Boolean);
      const shardIds = wanted.filter((w) => SHARD_ID.test(w));
      const parts = await planParts([...new Set(wanted.map((w) => w.replace(SHARD_ID, '')))].join(','));
      const matrix = parts.flatMap((p) =>
        p.plan.shards
          .filter((s) => !shardIds.length || shardIds.includes(s.id) || wanted.includes(p.id) || wanted.includes(p.area))
          .map((s) => ({ part: s.id, base: p.id, area: p.area, tests: p.testFiles.length, minutes: s.minutes, mutate: s.mutate.join(',') })),
      );
      if (!matrix.length) throw new Error('The filter picked no part');
      if (matrix.length > 256) throw new Error(`${matrix.length} shards: a GitHub matrix takes at most 256 jobs; pick fewer parts`);
      const json = JSON.stringify(matrix);
      console.log(json);
      if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `matrix=${json}\n`);
    } else if (command === 'check') {
      const parts = await planParts(filter);
      console.log('| Part | Area | Mutants | Test files | Test time in CI | Estimated minutes, one job | Shards | Longest shard (min) | Mutants across a cut |');
      console.log('|---|---|---|---|---|---|---|---|---|');
      let jobs = 0;
      let minutes = 0;
      for (const p of parts) {
        const longest = Math.max(...p.plan.shards.map((s) => s.minutes));
        jobs += p.plan.shards.length;
        minutes += p.plan.shards.reduce((n, s) => n + s.minutes, 0);
        console.log(`| ${p.id} | ${p.area} | ${p.plan.mutants} | ${p.testFiles.length} | ${(p.testSec / 60).toFixed(1)} min | ${Math.round(estimateMinutes(p.plan.mutants, p.testSec))} | ${p.plan.shards.length} | ${longest} | ${p.plan.lost} |`);
        if (longest > SHARD_BUDGET_MIN) throw new Error(`Part ${p.id}: a shard is estimated at ${longest} min, over the ${SHARD_BUDGET_MIN}-minute budget`);
      }
      console.log(`${parts.length} parts in ${jobs} jobs, about ${Math.round(minutes / 60)} runner hours; all source files and test entries found.`);
    } else {
      throw new Error(`Unknown command "${command}" (check, matrix)`);
    }
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
  }
}
