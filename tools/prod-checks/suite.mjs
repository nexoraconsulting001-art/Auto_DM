/**
 * Running the test suite for R-05 and comparing two runs of it.
 *
 *   await runSuite({ cwd, env, patterns, resultFile, concurrency, timeoutMs })   -> { code, timedOut, rows }
 *   await runSplit({ cwd, env, files, resultFile, concurrency, timeoutMs })      the same, with SOLO_FILES (tools/ci-shard.mjs) run alone
 *   failures(rows)                    the tests that failed, each { key, file, name, error }
 *   compareRuns(production, simple)   -> { onlyHere, onBoth, notThere }  what fails only on the production drivers, what fails on
 *                                     both, and what failed on the production drivers but did not run (or was skipped) on the simple ones
 *   gitState(cwd) / sourceChanges(before, after)   proof that the run changed no source file
 *
 * A test is named by its file, line and title: the same on both runs, since both run the same files.
 */
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { soloSplit } from '../ci-shard.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPORTER = pathToFileURL(path.join(HERE, 'suite-reporter.mjs')).href;

export const keyOf = (row) => `${row.file}:${row.line}:${row.column} ${row.name}`;

export function readRows(file) {
  if (!fs.existsSync(file)) return [];
  const rows = [];
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      rows.push(JSON.parse(line));
    } catch {
      // a line cut short by a crash
    }
  }
  return rows;
}

/**
 * The tests that failed. A suite that failed with no failing test inside it (a hook that threw, a file that crashed before its
 * tests ran) counts as one failure of its own.
 */
export function failures(rows) {
  const real = rows.filter((r) => !r.ok && !r.skipped);
  const byFile = new Map();
  for (const r of real) byFile.set(r.file, [...(byFile.get(r.file) ?? []), r]);
  const picked = [];
  for (const list of byFile.values()) {
    const leaf = list.filter((r) => !r.suite);
    if (leaf.length) picked.push(...leaf);
    else picked.push(...list.filter((r) => r.nesting === Math.min(...list.map((x) => x.nesting))));
  }
  const seen = new Set();
  const out = [];
  for (const r of picked) {
    const key = keyOf(r);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ key, file: r.file, name: r.name, error: r.error ?? '' });
  }
  return out;
}

export function counts(rows) {
  const leaf = rows.filter((r) => !r.suite);
  return { passed: leaf.filter((r) => r.ok && !r.skipped).length, skipped: leaf.filter((r) => r.skipped).length, failed: failures(rows).length, files: new Set(rows.map((r) => r.file).filter(Boolean)).size };
}

/**
 * `simple` holds the rerun, on the simple drivers, of the files that failed on the production ones. A test with no result
 * there (skipped, as C-09's full-volume run is without real Postgres, or never reached) is in neither onlyHere nor onBoth:
 * it is in notThere, with a note saying which, since the rerun cannot say whether the drivers broke it.
 */
export function compareRuns(production, simple) {
  const onProduction = failures(production);
  const simpleFailed = new Set(failures(simple).map((f) => f.key));
  const simplePassed = new Set(simple.filter((r) => r.ok && !r.skipped && !r.suite).map(keyOf));
  const simpleSkipped = new Set(simple.filter((r) => r.skipped && !r.suite).map(keyOf));
  const onlyHere = [];
  const onBoth = [];
  const notThere = [];
  for (const f of onProduction) {
    if (simpleFailed.has(f.key)) onBoth.push(f);
    else if (simplePassed.has(f.key)) onlyHere.push(f);
    else notThere.push({ ...f, note: simpleSkipped.has(f.key) ? 'it is skipped on the simple drivers' : 'it did not run on the simple drivers' });
  }
  return { onlyHere, onBoth, notThere };
}

/** Runs `node --test` over the patterns. `env` is the whole environment of the run. */
export function runSuite({ cwd, env, patterns, resultFile, concurrency = 4, timeoutMs = 2_400_000, guard = true }) {
  const args = [];
  if (guard) args.push('--import', './tools/net-guard.mjs');
  args.push('--test', '--test-force-exit', `--test-concurrency=${concurrency}`, `--test-reporter=${REPORTER}`, `--test-reporter-destination=${resultFile}`, ...patterns);
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { cwd, env, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    let stderr = '';
    child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-4000); });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutMs);
    child.on('error', () => resolve({ code: -1, timedOut, rows: [], stderr }));
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, timedOut, rows: readRows(resultFile), stderr });
    });
  });
}

/** The results file of the run of SOLO_FILES, next to `resultFile`. */
export const aloneFile = (resultFile) => `${resultFile.replace(/\.jsonl$/, '')}.alone.jsonl`;

/**
 * runSuite over `files`, with the files of SOLO_FILES (tools/ci-shard.mjs) taken out of the run at `concurrency` and run
 * after it on their own, one file at a time, as the ci.yml jobs run every file: a full-volume test with a wall-clock limit
 * must not share the machine's CPU with other test files. Every file runs exactly once. One deadline (timeoutMs) covers both
 * runs; if the first uses it up, the second does not start and the result is timed out. The result is runSuite's, with the
 * rows of both runs, the first non-zero exit code, and `runs` naming the files of each run.
 */
export async function runSplit({ files, resultFile, timeoutMs = 2_400_000, concurrency = 4, run = runSuite, now = Date.now, ...rest }) {
  const { together, alone } = soloSplit(files);
  const start = now();
  const parts = [];
  const runs = [];
  if (together.length) {
    parts.push(await run({ ...rest, patterns: together, resultFile, concurrency, timeoutMs }));
    runs.push({ files: together, concurrency });
  }
  let timedOut = parts.some((p) => p.timedOut);
  if (alone.length && !timedOut) {
    const left = timeoutMs - (now() - start);
    if (left > 0) {
      parts.push(await run({ ...rest, patterns: alone, resultFile: aloneFile(resultFile), concurrency: 1, timeoutMs: left }));
      runs.push({ files: alone, concurrency: 1 });
    }
    timedOut = left <= 0 || parts.some((p) => p.timedOut);
  }
  const failedRun = parts.find((p) => p.code !== 0);
  return {
    code: failedRun ? failedRun.code : 0,
    timedOut,
    rows: parts.flatMap((p) => p.rows),
    stderr: parts.map((p) => p.stderr ?? '').filter(Boolean).join('\n').slice(-4000),
    runs,
  };
}

const git = (cwd, args) => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`git ${args[0]} failed: this is not a git checkout`);
  return r.stdout;
};

/** The commit, every tracked file that differs from it (with a hash of its content), and the new files under src/. */
export function gitState(cwd) {
  const head = git(cwd, ['rev-parse', 'HEAD']).trim();
  const changed = {};
  const names = git(cwd, ['diff', 'HEAD', '--name-only']).split('\n').filter(Boolean);
  const untracked = git(cwd, ['ls-files', '--others', '--exclude-standard', '--', 'src']).split('\n').filter(Boolean);
  for (const name of [...names, ...untracked]) {
    const file = path.join(cwd, name);
    changed[name] = fs.existsSync(file) ? crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') : 'deleted';
  }
  return { head, changed };
}

/** The names of the files that are different between two states, and whether the commit moved. */
export function sourceChanges(before, after) {
  const out = [];
  if (before.head !== after.head) out.push('the commit moved');
  for (const name of new Set([...Object.keys(before.changed), ...Object.keys(after.changed)])) {
    if (before.changed[name] !== after.changed[name]) out.push(`${name} ${before.changed[name] === undefined ? 'was added or changed' : after.changed[name] === undefined ? 'was restored' : 'changed'}`);
  }
  return out;
}
