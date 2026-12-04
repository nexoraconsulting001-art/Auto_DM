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

const add = (a, b) => Object.fromEntries(Object.keys(a).map((k) => [k, a[k] + b[k]]));

/** Mutation score in percent, or null when no mutant counted. covered: leave NoCoverage out. */
export function score(c, { covered = false } = {}) {
  const detected = c.killed + c.timeout;
  const valid = detected + c.survived + (covered ? 0 : c.noCoverage);
  return valid ? (100 * detected) / valid : null;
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
export function renderSummary({ title, header = [], parts }) {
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
