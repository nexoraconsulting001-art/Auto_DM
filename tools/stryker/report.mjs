/**
 * Turns Stryker's JSON reports (mutation-testing-report-schema, one per part of tools/stryker/parts.mjs) into the
 * Markdown summary tools/stryker-results.mjs writes. Pure functions, so test/tools/stryker-report.test.js can run them.
 *
 * Score, as Stryker counts it: detected (Killed, Timeout) over detected plus undetected (Survived, NoCoverage).
 * Compile and runtime errors, Ignored and Pending mutants count in neither.
 */
const DETECTED = new Set(['Killed', 'Timeout']);
const UNDETECTED = new Set(['Survived', 'NoCoverage']);
const INVALID = new Set(['CompileError', 'RuntimeError']);

/** Mutant counts of one report: { killed, timeout, survived, noCoverage, invalid, ignored, total }. */
export function countMutants(report) {
  const c = { killed: 0, timeout: 0, survived: 0, noCoverage: 0, invalid: 0, ignored: 0, total: 0 };
  for (const file of Object.values(report?.files ?? {})) {
    for (const m of file.mutants ?? []) {
      c.total++;
      if (m.status === 'Killed') c.killed++;
      else if (m.status === 'Timeout') c.timeout++;
      else if (m.status === 'Survived') c.survived++;
      else if (m.status === 'NoCoverage') c.noCoverage++;
      else if (INVALID.has(m.status)) c.invalid++;
      else c.ignored++;
    }
  }
  return c;
}

/** Mutation score in percent, or null when no mutant counted. covered: leave NoCoverage out. */
export function score(c, { covered = false } = {}) {
  const detected = c.killed + c.timeout;
  const valid = detected + c.survived + (covered ? 0 : c.noCoverage);
  return valid ? (100 * detected) / valid : null;
}

/**
 * Minimum mutation score per area (a ratchet): the area's score after the gap tests of round 22, run ebc2392, minus
 * about 2 points, so ordinary noise passes but a real loss of test strength fails. Raise a value when an area's score
 * rises for good; never lower one to make a run pass. Shard scores vary too much (12-97%) for a minimum per shard, so
 * Stryker's own thresholds.break stays null and this is checked over the whole area.
 * ebc2392 scores: auth 74.5, meta 73.5 (11 meta-gates shards missing), money 65.8, tenancy 82.9.
 */
export const AREA_MINIMUM = Object.freeze({ auth: 72, meta: 71, money: 63, tenancy: 80 });

const add = (a, b) => Object.fromEntries(Object.keys(a).map((k) => [k, a[k] + b[k]]));

/**
 * One verdict per area that has parts: { area, score, minimum, complete, ok }.
 * An area is judged only when every one of its parts has a report (complete); a partial score says nothing about the
 * area, so ok is null then. ok is false when the score is under the minimum, or the area has no minimum set.
 */
export function areaVerdicts(parts, minimum = AREA_MINIMUM) {
  const zero = countMutants(null);
  const byArea = new Map();
  for (const p of parts) {
    const a = byArea.get(p.area) ?? { counts: zero, complete: true };
    if (p.report) a.counts = add(a.counts, countMutants(p.report));
    else a.complete = false;
    byArea.set(p.area, a);
  }
  return [...byArea]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([area, { counts, complete }]) => {
      const s = score(counts);
      const min = Object.hasOwn(minimum, area) ? minimum[area] : null;
      const ok = !complete ? null : min != null && s != null && s >= min;
      return { area, score: s, minimum: min, complete, ok };
    });
}

const pct = (n) => (n == null ? '-' : `${n.toFixed(1)}%`);
const oneLine = (s, n = 80) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

/** Undetected mutants by file: Map(file -> [{ line, column, mutator, replacement, status }]), sorted by line. */
export function survivors(report) {
  const byFile = new Map();
  for (const [file, body] of Object.entries(report?.files ?? {})) {
    const rows = (body.mutants ?? [])
      .filter((m) => UNDETECTED.has(m.status))
      .map((m) => ({ line: m.location?.start?.line ?? 0, column: m.location?.start?.column ?? 0, mutator: m.mutatorName, replacement: m.replacement ?? '', status: m.status }))
      .sort((a, b) => a.line - b.line || a.column - b.column);
    if (rows.length) byFile.set(file, rows);
  }
  return byFile;
}

/**
 * The Markdown summary. parts: [{ part, area, report, note }], report null when the part has no report (note says why).
 * header: lines printed under the title (run, commit).
 */
export function renderSummary({ title, header = [], parts, minimum = AREA_MINIMUM }) {
  const md = [`# ${title}`, '', ...header, ''];
  const missing = parts.filter((p) => !p.report);
  if (missing.length) md.push(`**${missing.length} part(s) without a report:** ${missing.map((p) => `${p.part} (${p.note || 'no report'})`).join(', ')}`, '');

  const zero = countMutants(null);
  const areas = new Map();
  for (const p of parts) if (p.report) areas.set(p.area, add(areas.get(p.area) ?? zero, countMutants(p.report)));
  md.push('## Score by area', '', '| Area | Score | Covered score | Killed | Timeout | Survived | No coverage | Errors | Ignored | Total |', '|---|---|---|---|---|---|---|---|---|---|');
  let all = zero;
  for (const [area, c] of [...areas].sort(([a], [b]) => a.localeCompare(b))) {
    all = add(all, c);
    md.push(`| ${area} | ${pct(score(c))} | ${pct(score(c, { covered: true }))} | ${c.killed} | ${c.timeout} | ${c.survived} | ${c.noCoverage} | ${c.invalid} | ${c.ignored} | ${c.total} |`);
  }
  md.push(`| **all** | ${pct(score(all))} | ${pct(score(all, { covered: true }))} | ${all.killed} | ${all.timeout} | ${all.survived} | ${all.noCoverage} | ${all.invalid} | ${all.ignored} | ${all.total} |`, '');

  md.push('## Minimum score by area', '', '| Area | Score | Minimum | Verdict |', '|---|---|---|---|');
  for (const v of areaVerdicts(parts, minimum)) {
    const verdict = v.ok == null ? 'not judged: a part has no report' : v.ok ? 'pass' : v.minimum == null ? 'FAIL: no minimum set' : 'FAIL: under the minimum';
    md.push(`| ${v.area} | ${pct(v.score)} | ${v.minimum == null ? '-' : `${v.minimum}%`} | ${verdict} |`);
  }
  md.push('');

  md.push('## Score by part', '', '| Part | Area | Score | Covered score | Killed | Timeout | Survived | No coverage | Total |', '|---|---|---|---|---|---|---|---|---|');
  for (const p of [...parts].sort((a, b) => a.area.localeCompare(b.area) || a.part.localeCompare(b.part))) {
    if (!p.report) {
      md.push(`| ${p.part} | ${p.area} | - | - | - | - | - | - | ${p.note || 'no report'} |`);
      continue;
    }
    const c = countMutants(p.report);
    md.push(`| ${p.part} | ${p.area} | ${pct(score(c))} | ${pct(score(c, { covered: true }))} | ${c.killed} | ${c.timeout} | ${c.survived} | ${c.noCoverage} | ${c.total} |`);
  }
  md.push('');

  // A file split over parts (a line range each) is listed once, its survivors merged.
  const files = new Map();
  for (const p of parts) for (const [file, rows] of survivors(p.report)) files.set(file, [...(files.get(file) ?? []), ...rows.map((r) => ({ ...r, part: p.part }))]);
  md.push('## Surviving mutants by file', '', 'Survived: tests ran the code and still passed. No coverage: no test of the part reached it.', '');
  if (!files.size) md.push('None.', '');
  for (const [file, rows] of [...files].sort(([a], [b]) => a.localeCompare(b))) {
    rows.sort((a, b) => a.line - b.line || a.column - b.column);
    const survived = rows.filter((r) => r.status === 'Survived').length;
    md.push(`### ${file} (${survived} survived, ${rows.length - survived} no coverage)`, '');
    for (const r of rows) md.push(`- L${r.line}:${r.column} ${r.mutator}${r.status === 'NoCoverage' ? ' [no coverage]' : ''}: \`${oneLine(r.replacement).replaceAll('`', "'")}\``);
    md.push('');
  }
  return `${md.join('\n')}\n`;
}
