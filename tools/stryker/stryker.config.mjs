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

export default {
  testRunner: 'tap',
  coverageAnalysis: 'perTest',
  mutate: part.mutate,
  tap: {
    testFiles: part.testFiles,
    // Relative paths resolve in Stryker's sandbox (a copy of the checkout), so the net guard is the sandbox's copy.
    nodeArgs: ['--import', './tools/net-guard.mjs', '--test-reporter=tap', '--test-force-exit', '-r', '{{hookFile}}', '{{testFile}}'],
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
  concurrency: Number(process.env.STRYKER_CONCURRENCY) || Math.max(1, os.availableParallelism?.() ?? os.cpus().length),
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
