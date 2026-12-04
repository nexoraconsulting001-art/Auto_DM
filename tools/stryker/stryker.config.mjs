/**
 * Stryker config for one part of tools/stryker/parts.mjs, picked by STRYKER_PART. Used only by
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
import { resolvePart } from './parts.mjs';

const id = process.env.STRYKER_PART;
if (!id) throw new Error('Set STRYKER_PART to a part id from tools/stryker/parts.mjs');
const part = resolvePart(id);
const out = `reports/stryker/${part.id}`;
const concurrency = Number(process.env.STRYKER_CONCURRENCY) || Math.max(1, os.availableParallelism?.() ?? os.cpus().length);
// Each test process's JavaScript heap gets its share of the machine, less what Stryker, its runner processes and the
// GitHub runner itself need. A test file uses under 1 GB; a mutant that allocates without end now stops at this limit
// (the test process fails, the mutant is detected) instead of growing to Node's default of about a quarter of the
// machine in each of the four processes. The workflow's cgroup bounds the rest (PGlite's memory is outside this heap).
const heapMb = Math.min(4096, Math.max(1024, Math.floor((os.totalmem() / 2 ** 20 - 3072) / concurrency)));

export default {
  testRunner: 'tap',
  coverageAnalysis: 'perTest',
  mutate: part.mutate,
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
  // TODO(stryker baseline): set thresholds.break per area once the first full run's scores are known (see
  // tools/stryker-results.mjs). Until then a low score never fails the job.
  thresholds: { high: 80, low: 60, break: null },
  incremental: process.env.STRYKER_INCREMENTAL === '1',
  incrementalFile: `reports/stryker-incremental/${part.id}.json`,
  concurrency,
  // Each test file boots its own database, so runs are seconds long and vary under load.
  timeoutMS: 30_000,
  timeoutFactor: 2,
  // The dry run runs every test file of the part once, one after another.
  dryRunTimeoutMinutes: 120,
  tempDirName: '.stryker-tmp',
  cleanTempDir: true,
  logLevel: 'info',
  fileLogLevel: 'off',
};
