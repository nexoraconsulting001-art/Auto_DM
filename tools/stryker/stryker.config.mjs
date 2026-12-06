/**
 * Stryker config for one shard of a part of tools/stryker/parts.mjs: STRYKER_PART the part (its tests), STRYKER_SHARD
 * the shard's id (its report and incremental file) and STRYKER_MUTATE its source lines, comma separated, as the
 * workflow's matrix gives them. Without the last two the shard is the whole part. Used only by
 * .github/workflows/stryker.yml, which installs Stryker itself (a pinned version, outside package-lock.json):
 *
 *   STRYKER_PART=money-refunds NODE_ENV=test stryker run tools/stryker/stryker.config.mjs
 *
 * Do not run this on a laptop: a part takes hours.
 *
 * Runner: @stryker-mutator/tap-runner runs each test file as its own node process (`node <file>`, node:test printing
 * TAP), with the same net guard as `npm test`. Coverage is per test file, so a mutant runs only the files that reached
 * it. Without `node --test`, node:test does not set NODE_TEST_CONTEXT, so the workflow sets NODE_ENV=test, which picks
 * the built-in database (PGlite) as `npm test` does.
 */
import os from 'node:os';
import { mutateFiles, resolvePart } from './parts.mjs';

const id = process.env.STRYKER_PART;
if (!id) throw new Error('Set STRYKER_PART to a part id from tools/stryker/parts.mjs');
const part = resolvePart(id);
const shard = process.env.STRYKER_SHARD || part.id;
if (!/^[a-z0-9-]+$/.test(shard) || !shard.startsWith(part.id)) throw new Error(`STRYKER_SHARD "${shard}" is not a shard of ${part.id}`);
const mutate = process.env.STRYKER_MUTATE ? process.env.STRYKER_MUTATE.split(',').map((e) => e.trim()).filter(Boolean) : part.mutate;
const own = new Set(part.mutate.flatMap(mutateFiles));
for (const entry of mutate) if (!mutateFiles(entry).every((f) => own.has(f)) || !mutateFiles(entry).length) throw new Error(`STRYKER_MUTATE: ${entry} is not source of ${part.id}`);
const out = `reports/stryker/${shard}`;
const concurrency = Number(process.env.STRYKER_CONCURRENCY) || Math.max(1, os.availableParallelism?.() ?? os.cpus().length);
// Each test process's JavaScript heap gets its share of the machine, less what Stryker, its runner processes and the
// GitHub runner itself need. A test file uses under 1 GB; a mutant that allocates without end now stops at this limit
// (the test process fails, the mutant is detected) instead of growing to Node's default of about a quarter of the
// machine in each of the four processes. The workflow's cgroup bounds the rest (PGlite's memory is outside this heap).
const heapMb = Math.min(4096, Math.max(1024, Math.floor((os.totalmem() / 2 ** 20 - 3072) / concurrency)));

export default {
  testRunner: 'tap',
  coverageAnalysis: 'perTest',
  mutate,
  tap: {
    testFiles: part.testFiles,
    // Relative paths resolve in Stryker's sandbox (a copy of the checkout), so the net guard is the sandbox's copy.
    // test-process.mjs makes a test process, not Stryker, the one ended when the workflow's memory limit is reached.
    nodeArgs: [
      `--max-old-space-size=${heapMb}`,
      '--import',
      './tools/stryker/test-process.mjs',
      '--import',
      './tools/net-guard.mjs',
      '--test-reporter=tap',
      '--test-force-exit',
      '-r',
      '{{hookFile}}',
      '{{testFile}}',
    ],
    forceBail: true,
  },
  reporters: ['json', 'html', 'clear-text', 'progress-append-only'],
  jsonReporter: { fileName: `${out}/mutation.json` },
  htmlReporter: { fileName: `${out}/mutation.html` },
  clearTextReporter: { allowColor: false, logTests: false, maxTestsToLog: 0 },
  // No minimum per shard: shard scores vary from 12% to 97%. The minimum is per area (AREA_MINIMUM in
  // tools/stryker/report.mjs), checked by tools/stryker-results.mjs over every shard's report (exit 3 when under).
  thresholds: { high: 80, low: 60, break: null },
  incremental: process.env.STRYKER_INCREMENTAL === '1',
  incrementalFile: `reports/stryker-incremental/${shard}.json`,
  concurrency,
  // Each test file boots its own database, so runs are seconds long and vary under load.
  timeoutMS: 30_000,
  timeoutFactor: 2,
  // The dry run runs every test file of the part once, one after another (meta-gates' take about 45 minutes).
  dryRunTimeoutMinutes: 120,
  tempDirName: '.stryker-tmp',
  cleanTempDir: true,
  logLevel: 'info',
  fileLogLevel: 'off',
};
