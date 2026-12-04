/**
 * The parts Stryker mutation testing is split into, for .github/workflows/stryker.yml. Each part mutates a few source
 * files (or a line range of a big one) and runs only the test files that exercise them, so a part fits in one GitHub
 * runner's time limit. Four areas: money, auth (sign-in), tenancy (business separation) and meta (Meta compliance).
 *
 *   node tools/stryker/parts.mjs check            checks every part (files exist, tests found) and prints its size
 *   node tools/stryker/parts.mjs matrix [filter]  the workflow's matrix as JSON; in GitHub Actions also written to
 *                                                 GITHUB_OUTPUT as `matrix`. filter: comma-separated areas or part ids
 *
 * tools/stryker/stryker.config.mjs reads one part (STRYKER_PART) through resolvePart().
 *
 * Tests: a path ending in "/" means every *.test.js under that folder; anything else is one test file. Every entry
 * must match at least one file, so a moved or renamed test fails `check` instead of silently dropping out.
 *
 * Sizing: Stryker runs each test file of a part once with coverage (the dry run), then, for every mutant, only the
 * test files that reached it. A part that grows past the runner limit should be split by file or by line range.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export const AREAS = {
  money: 'Payments, billing, refunds, usage and balances, referrals',
  auth: 'Sign-in, sessions, team and invites',
  tenancy: 'Business separation: tenant context, database access, entitlement flags',
  meta: 'Meta compliance: send rules, gates, budgets, Instagram token rules',
};

/** A line range of one file, as Stryker's mutate syntax ("file:from-to"); `to` null means the last line. */
function lines(file, from, to = null) {
  const end = to ?? fs.readFileSync(path.join(root, file), 'utf8').split('\n').length;
  return `${file}:${from}-${end}`;
}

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
      'test/final/money/managed-transfer.test.js',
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
  { id: 'money-billing-service-a', mutate: [lines('src/modules/billing/service.js', 1, 804)], tests: BILLING_TESTS },
  { id: 'money-billing-service-b', mutate: [lines('src/modules/billing/service.js', 805)], tests: BILLING_TESTS },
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
      'test/p4/payments/reconcile.test.js',
      'test/p4/spec-p4/refunds-orders.test.js',
      'test/final/money/own-account-refund.test.js',
      'test/final/money/refund-reauth.test.js',
      'test/final/money/refund-reversal.test.js',
      'test/final/money/refund-sweep.test.js',
      'test/final/auth/refund-reauth.test.js',
      'test/final/seller-ui/refund-fresh.test.js',
    ],
  },
  {
    id: 'money-referrals',
    mutate: ['src/modules/referrals/service.js', 'src/modules/referrals/repo.js', 'src/modules/referrals/index.js'],
    tests: ['test/p4/engagement/referrals.test.js', 'test/p7/signup-plans/referrals.test.js', 'test/final/money/referral-credit.test.js'],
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
      'test/p5/accounts/browser.test.js',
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
  { id: 'meta-send-a', mutate: [lines('src/modules/compliance/send.js', 1, 746)], tests: SEND_TESTS },
  { id: 'meta-send-b', mutate: [lines('src/modules/compliance/send.js', 747)], tests: SEND_TESTS },
  {
    id: 'meta-inbound',
    mutate: ['src/modules/compliance/inbound.js', 'src/modules/compliance/intake.js', 'src/modules/compliance/words.js', 'src/modules/compliance/channels.js'],
    tests: [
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
function mutateFiles(entry) {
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

/** Seconds the part's tests took in CI (tools/ci-timings.json); files with no time count as the median. */
function testSeconds(files) {
  let timings = {};
  try {
    timings = JSON.parse(fs.readFileSync(path.join(root, 'tools', 'ci-timings.json'), 'utf8'));
  } catch {
    /* no timings: every file counts as the fallback */
  }
  const known = Object.values(timings).sort((a, b) => a - b);
  const median = known.length ? known[known.length >> 1] : 20_000;
  return Math.round(files.reduce((sum, f) => sum + (timings[f] ?? median), 0) / 1000);
}

function sourceLines(entry) {
  const range = /:(\d+)-(\d+)$/.exec(entry);
  if (range) return Number(range[2]) - Number(range[1]) + 1;
  return mutateFiles(entry).reduce((n, f) => n + fs.readFileSync(path.join(root, f), 'utf8').split('\n').length, 0);
}

if (import.meta.url === `file://${process.argv[1]?.startsWith('/') ? '' : '/'}${path.resolve(process.argv[1] ?? '').replaceAll('\\', '/')}`) {
  const [command = 'check', filter = ''] = process.argv.slice(2);
  try {
    if (command === 'matrix') {
      const matrix = selectParts(filter).map((p) => ({ part: p.id, area: p.area, tests: p.testFiles.length }));
      if (!matrix.length) throw new Error('The filter picked no part');
      const json = JSON.stringify(matrix);
      console.log(json);
      if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `matrix=${json}\n`);
    } else if (command === 'check') {
      const parts = selectParts(filter);
      console.log('| Part | Area | Source lines | Test files | Test time in CI (dry run) |');
      console.log('|---|---|---|---|---|');
      for (const p of parts) {
        const sec = testSeconds(p.testFiles);
        console.log(`| ${p.id} | ${p.area} | ${p.mutate.reduce((n, e) => n + sourceLines(e), 0)} | ${p.testFiles.length} | ${(sec / 60).toFixed(1)} min |`);
      }
      console.log(`${parts.length} parts, all source files and test entries found.`);
    } else {
      throw new Error(`Unknown command "${command}" (check, matrix)`);
    }
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
  }
}
