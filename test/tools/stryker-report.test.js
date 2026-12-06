// tools/stryker: the parts the mutation workflow runs, and the summary tools/stryker-results.mjs writes from their reports.
import test from 'node:test';
import assert from 'node:assert/strict';
import { AREAS, PARTS, SHARD_BUDGET_MIN, estimateMinutes, planParts, planShards, resolvePart, selectParts } from '../../tools/stryker/parts.mjs';
import { AREA_MINIMUM, areaVerdicts, countMutants, renderSummary, score, survivors } from '../../tools/stryker/report.mjs';

const mutant = (id, status, line, mutatorName = 'EqualityOperator', replacement = 'a !== b') => ({
  id: String(id),
  mutatorName,
  replacement,
  status,
  location: { start: { line, column: 3 }, end: { line, column: 9 } },
});
const report = (files) => ({ schemaVersion: '2', thresholds: { high: 80, low: 60 }, files });

test('every part resolves: its source files and every test entry exist, in a known area', () => {
  const ids = new Set();
  for (const p of PARTS) {
    assert.ok(!ids.has(p.id), `duplicate part ${p.id}`);
    ids.add(p.id);
    const part = resolvePart(p.id);
    assert.ok(AREAS[part.area], `${p.id} area`);
    assert.ok(part.testFiles.length > 0, `${p.id} has tests`);
    for (const f of part.testFiles) assert.match(f, /^test\/.+\.test\.js$/);
  }
  for (const area of Object.keys(AREAS)) assert.ok(selectParts(area).length > 0, `area ${area} has parts`);
});

test('selectParts takes areas and part ids, and refuses unknown names', () => {
  assert.deepEqual(selectParts('money-referrals').map((p) => p.id), ['money-referrals']);
  assert.ok(selectParts('tenancy,money-referrals').every((p) => p.area === 'tenancy' || p.id === 'money-referrals'));
  assert.equal(selectParts('').length, PARTS.length);
  assert.throws(() => selectParts('nope'), /neither an area/);
});

test('counts and score follow Stryker: (killed + timeout) / (those + survived + no coverage)', () => {
  const r = report({
    'src/a.js': { language: 'javascript', source: '', mutants: [mutant(1, 'Killed', 1), mutant(2, 'Timeout', 2), mutant(3, 'Survived', 3), mutant(4, 'NoCoverage', 4), mutant(5, 'CompileError', 5), mutant(6, 'Ignored', 6)] },
  });
  const c = countMutants(r);
  assert.deepEqual(c, { killed: 1, timeout: 1, survived: 1, noCoverage: 1, invalid: 1, ignored: 1, total: 6 });
  assert.equal(score(c), 50);
  assert.equal(Math.round(score(c, { covered: true })), 67);
  assert.equal(score(countMutants(report({}))), null);
});

test('survivors are grouped by file and sorted by line', () => {
  const r = report({ 'src/b.js': { mutants: [mutant(1, 'Survived', 9), mutant(2, 'Killed', 1), mutant(3, 'NoCoverage', 2)] }, 'src/c.js': { mutants: [mutant(4, 'Killed', 1)] } });
  const s = survivors(r);
  assert.deepEqual([...s.keys()], ['src/b.js']);
  assert.deepEqual(s.get('src/b.js').map((m) => [m.line, m.status]), [[2, 'NoCoverage'], [9, 'Survived']]);
});

test('the summary has a score per area and part, merges a file split over parts, and names parts without a report', () => {
  const a = report({ 'src/x.js': { mutants: [mutant(1, 'Killed', 1), mutant(2, 'Survived', 20, 'BooleanLiteral', 'false')] } });
  const b = report({ 'src/x.js': { mutants: [mutant(3, 'Killed', 900), mutant(4, 'NoCoverage', 901, 'StringLiteral', '"`multi\n line`"')] } });
  const md = renderSummary({
    title: 'Stryker results for abc1234',
    header: ['Run x.'],
    parts: [
      { part: 'money-x-a', area: 'money', report: a, note: '' },
      { part: 'money-x-b', area: 'money', report: b, note: '' },
      { part: 'meta-y', area: 'meta', report: null, note: 'no artifact, job cancelled' },
    ],
  });
  assert.match(md, /\| money \| 50\.0% \| 66\.7% \| 2 \| 0 \| 1 \| 1 \|/);
  assert.match(md, /\| money-x-a \| money \| 50\.0% \|/);
  assert.match(md, /\| meta-y \| meta \| - \|.*no artifact, job cancelled \|/);
  assert.match(md, /without a report:\*\* meta-y/);
  assert.equal(md.match(/^### src\/x\.js \(1 survived, 1 no coverage\)$/gm)?.length, 1);
  assert.match(md, /- L20:3 BooleanLiteral: `false`/);
  assert.match(md, /- L901:3 StringLiteral \[no coverage\]: `"'multi line'"`/);
  assert.ok(md.indexOf('L20:3') < md.indexOf('L901:3'));
});

test('every area has a minimum score, and the minimums are real percentages', () => {
  assert.deepEqual(Object.keys(AREA_MINIMUM).sort(), Object.keys(AREAS).sort());
  for (const [area, min] of Object.entries(AREA_MINIMUM)) assert.ok(Number.isFinite(min) && min > 0 && min <= 100, area);
});

test('areaVerdicts: an area passes at or over its minimum, fails under it, and is not judged while a part has no report', () => {
  const killed = (n, survived) => report({ 'src/a.js': { mutants: [...Array(n)].map((_, i) => mutant(i, 'Killed', i + 1)).concat([...Array(survived)].map((_, i) => mutant(100 + i, 'Survived', 200 + i))) } });
  const parts = [
    { part: 'money-a', area: 'money', report: killed(7, 3), note: '' }, // 70%
    { part: 'money-b', area: 'money', report: killed(1, 0), note: '' }, // money: 8 of 11 = 72.7%
    { part: 'auth-a', area: 'auth', report: killed(6, 4), note: '' }, // 60%
    { part: 'meta-a', area: 'meta', report: killed(1, 9), note: '' }, // 10%, but meta-b has no report
    { part: 'meta-b', area: 'meta', report: null, note: 'no artifact, job failure' },
    { part: 'tenancy-a', area: 'tenancy', report: killed(3, 1), note: '' }, // 75%, no minimum set below
  ];
  const v = Object.fromEntries(areaVerdicts(parts, { money: 72.7, auth: 60.1, meta: 50 }).map((x) => [x.area, x]));
  assert.equal(v.money.ok, true, 'over the minimum');
  assert.equal(v.auth.ok, false, 'just under the minimum');
  assert.equal(v.meta.ok, null, 'a missing part means the area is not judged, even when the parts that reported are low');
  assert.equal(v.meta.complete, false);
  assert.equal(v.tenancy.ok, false, 'an area with no minimum set fails rather than passing unchecked');
  assert.equal(areaVerdicts([{ part: 'money-a', area: 'money', report: killed(7, 3), note: '' }], { money: 70 })[0].ok, true, 'exactly the minimum passes');

  const md = renderSummary({ title: 't', parts, minimum: { money: 72.7, auth: 60.1, meta: 50 } });
  assert.match(md, /\| auth \| 60\.0% \| 60\.1% \| FAIL: under the minimum \|/);
  assert.match(md, /\| money \| 72\.7% \| 72\.7% \| pass \|/);
  assert.match(md, /\| meta \| 10\.0% \| 50% \| not judged: a part has no report \|/);
  assert.match(md, /\| tenancy \| 75\.0% \| - \| FAIL: no minimum set \|/);
});

// Sizing: a job's time is the dry run plus mutants x the part's test time, so a part is cut into shards by line ranges.
const sizing = { mutantFactor: 0.5, runnerCpus: 4, setupMinutes: 4, budgetMinutes: 60 };
const inRange = (entry, file, [s, e]) => {
  const m = /^(.*?)(?::(\d+)-(\d+))?$/.exec(entry);
  return m[1] === file && (!m[2] || (s >= Number(m[2]) && e <= Number(m[3])));
};
const covered = (shards, segments) => segments.reduce((n, seg) => n + seg.spans.filter((span) => shards.some((sh) => sh.mutate.some((e) => inRange(e, seg.file, span)))).length, 0);

test('estimateMinutes: setup, the dry run, then each mutant a share of a pass over the test files on every runner CPU', () => {
  assert.equal(estimateMinutes(0, 120, sizing), 4 + 2);
  assert.equal(estimateMinutes(100, 120, sizing), 4 + 2 + (100 * 0.5 * 120) / 4 / 60);
});

test('planShards keeps a small part whole and cuts a big one into shards under the budget, every mutant in one', () => {
  const one = planShards('money-x', [{ file: 'src/a.js', from: 1, to: 50, whole: true, spans: [[3, 3], [10, 12]] }], 60, sizing);
  assert.deepEqual(one.shards.map((s) => [s.id, s.mutate, s.mutants]), [['money-x', ['src/a.js'], 2]]);
  // 600 one-line mutants, one per line of two files; 60 s of tests: 0.125 min a mutant, room for 432 in 60 minutes.
  const segments = [
    { file: 'src/a.js', from: 1, to: 400, whole: true, spans: Array.from({ length: 400 }, (_, i) => [i + 1, i + 1]) },
    { file: 'src/b.js', from: 1, to: 200, whole: true, spans: Array.from({ length: 200 }, (_, i) => [i + 1, i + 1]) },
  ];
  const plan = planShards('money-x', segments, 60, sizing);
  assert.equal(plan.mutants, 600);
  assert.equal(plan.lost, 0);
  assert.deepEqual(plan.shards.map((s) => s.id), ['money-x-1of2', 'money-x-2of2']);
  for (const s of plan.shards) assert.ok(s.minutes <= sizing.budgetMinutes, `${s.id} ${s.minutes} min`);
  assert.equal(plan.shards.reduce((n, s) => n + s.mutants, 0), 600);
  assert.equal(covered(plan.shards, segments), 600);
  assert.deepEqual(plan.shards[0].mutate, ['src/a.js:1-300']);
  assert.deepEqual(plan.shards[1].mutate, ['src/a.js:301-400', 'src/b.js']);
});

test('planShards cuts where no mutant crosses, and counts a mutant around every possible cut as lost', () => {
  // Functions of 10 lines (a mutant over each whole body, one per line inside) in one big function's body (lines 1-400).
  const spans = [[1, 400]];
  for (let f = 0; f < 40; f++) {
    spans.push([f * 10 + 1, f * 10 + 10]);
    for (let l = 2; l <= 10; l++) spans.push([f * 10 + l, f * 10 + l]);
  }
  const segments = [{ file: 'src/a.js', from: 1, to: 400, whole: true, spans: spans.sort((a, b) => a[0] - b[0] || a[1] - b[1]) }];
  const plan = planShards('meta-x', segments, 60, sizing);
  assert.ok(plan.shards.length > 1);
  assert.equal(plan.lost, plan.shards.length - 1, 'only the enclosing mutant crosses each cut');
  for (const s of plan.shards.slice(0, -1)) assert.match(s.mutate.at(-1), /:\d+-\d*0$/, `${s.id} ends at a function's end`);
  assert.equal(covered(plan.shards, segments), 401 - 1);
  for (const s of plan.shards) assert.ok(s.minutes <= sizing.budgetMinutes, `${s.id} ${s.minutes} min`);
});

test('planShards refuses a part whose dry run alone fills the job', () => {
  assert.throws(() => planShards('meta-x', [{ file: 'src/a.js', from: 1, to: 2, whole: true, spans: [[1, 1]] }], 3500, sizing), /dry run alone/);
});

test('every part plans into shards that fit the budget and leave few mutants out (Stryker\'s own mutant count)', async () => {
  const parts = await planParts();
  assert.equal(parts.length, PARTS.length);
  for (const p of parts) {
    assert.ok(p.plan.mutants > 0, `${p.id} has mutants`);
    for (const s of p.plan.shards) {
      assert.ok(s.minutes <= SHARD_BUDGET_MIN, `${s.id} is planned at ${s.minutes} min`);
      for (const entry of s.mutate) assert.match(entry, /^src\/[\w/.-]+\.js(:\d+-\d+)?$/, `${s.id} mutate entry`);
    }
    assert.ok(p.plan.lost <= p.plan.mutants * 0.02, `${p.id}: ${p.plan.lost} of ${p.plan.mutants} mutants cross a cut`);
    assert.equal(new Set(p.plan.shards.map((s) => s.id)).size, p.plan.shards.length);
  }
});
