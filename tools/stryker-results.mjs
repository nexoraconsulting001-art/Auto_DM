/**
 * `node tools/stryker-results.mjs [sha] [--run id] [--out file] [--repo owner/name]`
 *
 * Reads a run of .github/workflows/stryker.yml (the newest one for the commit, default HEAD, or --run) and writes a
 * Markdown summary: the mutation score per area and per part, then the surviving mutants grouped by file with line
 * and mutator. Each part's JSON report is downloaded from its `stryker-<part>` artifact.
 * Default output: stryker-<sha7>.md in the tmp folder beside the main checkout (the parent of the repository's shared
 * .git folder, then tmp), so every worktree writes to the same place.
 *
 * Needs a GitHub sign-in (tools/gh-api.mjs): artifacts cannot be downloaded without one.
 * Exit 0 every part has a report and every area meets its minimum score (AREA_MINIMUM in tools/stryker/report.mjs),
 * 1 a part has none (failed, cancelled, timed out), 2 the run has not finished, 3 an area whose parts all reported is
 * under its minimum (checked before 1, so a low area is never hidden by a missing part elsewhere).
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { unzip } from './gh-e2e-report.mjs';
import { githubClient, option, positional, readToken, repoName } from './gh-api.mjs';
import { areaVerdicts, renderSummary } from './stryker/report.mjs';

const WORKFLOW = 'stryker.yml';
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();

function defaultOut(sha) {
  const common = path.resolve(git('rev-parse', '--path-format=absolute', '--git-common-dir'));
  return path.join(path.dirname(path.dirname(common)), 'tmp', `stryker-${sha.slice(0, 7)}.md`);
}

async function main() {
  const repo = repoName();
  if (!repo) throw new Error('No repository: pass --repo owner/name');
  const token = readToken();
  if (!token) throw new Error('No GitHub sign-in found (git credential fill for github.com); artifacts need one');
  const { get, getAll, download } = githubClient({ token, userAgent: 'stryker-results' });

  let run;
  const runId = option('run', null);
  if (runId) run = await get(`/repos/${repo}/actions/runs/${encodeURIComponent(runId)}`);
  else {
    const sha = git('rev-parse', positional()[0] ?? 'HEAD');
    const runs = await getAll(`/repos/${repo}/actions/workflows/${WORKFLOW}/runs?head_sha=${sha}`, 'workflow_runs').catch((err) => {
      throw / 404 /.test(err.message) ? new Error(`${WORKFLOW} is not on GitHub's default branch or the pushed branch yet (${err.message})`) : err;
    });
    run = runs.sort((a, b) => new Date(b.created_at) - new Date(a.created_at))[0];
    if (!run) throw new Error(`No ${WORKFLOW} run for ${sha.slice(0, 7)} in ${repo}. Start one: gh workflow run ${WORKFLOW} --ref <branch>`);
  }
  const sha = run.head_sha;
  const out = path.resolve(option('out', defaultOut(sha)));

  const jobs = await getAll(`/repos/${repo}/actions/runs/${run.id}/jobs?filter=latest`, 'jobs');
  const partJobs = new Map();
  for (const job of jobs) {
    const m = /^Stryker (\S+)$/.exec(job.name);
    if (m) partJobs.set(m[1], job);
  }
  const artifacts = (await getAll(`/repos/${repo}/actions/runs/${run.id}/artifacts`, 'artifacts')).filter((a) => a.name.startsWith('stryker-'));
  const names = new Set([...partJobs.keys(), ...artifacts.map((a) => a.name.slice('stryker-'.length))]);

  const parts = [];
  for (const part of [...names].sort()) {
    const job = partJobs.get(part);
    const art = artifacts.find((a) => a.name === `stryker-${part}`);
    const state = job ? job.conclusion ?? job.status : 'no job';
    let report = null;
    let note = art ? '' : `no artifact, job ${state}`;
    if (art?.expired) note = 'artifact expired';
    else if (art) {
      try {
        const res = await download(`/repos/${repo}/actions/artifacts/${art.id}/zip`);
        if (!res.ok) throw new Error(`download answered ${res.status}`);
        const files = unzip(Buffer.from(await res.arrayBuffer()));
        const json = Object.keys(files).find((name) => name.endsWith('mutation.json'));
        if (!json) throw new Error('no mutation.json in the artifact');
        report = JSON.parse(files[json].toString('utf8'));
      } catch (err) {
        note = `could not read the report: ${err.message}`;
      }
    }
    if (report && job && job.conclusion !== 'success') note = `job ${state}`;
    parts.push({ part, area: part.split('-')[0], report, note });
  }

  const header = [
    `Run ${run.html_url} (${run.status}${run.conclusion ? `, ${run.conclusion}` : ''}), commit ${sha} in ${repo}.`,
    `Written ${new Date().toISOString()}. Per-part HTML reports: the run's stryker-<part> artifacts.`,
  ];
  if (run.status !== 'completed') header.push('', '**The run has not finished: parts still running have no report yet.**');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, renderSummary({ title: `Stryker results for ${sha.slice(0, 7)}`, header, parts }));
  console.log(`Wrote ${out}`);
  if (run.status !== 'completed') return 2;
  const low = areaVerdicts(parts).filter((v) => v.ok === false);
  if (low.length) {
    console.error(`Under the minimum score: ${low.map((v) => `${v.area} ${v.score == null ? '-' : v.score.toFixed(1)}% (minimum ${v.minimum ?? 'not set'})`).join(', ')}`);
    return 3;
  }
  return parts.length && parts.every((p) => p.report && !p.note) ? 0 : 1;
}

try {
  process.exitCode = await main();
} catch (err) {
  console.error(err.message);
  process.exitCode = 1;
}
