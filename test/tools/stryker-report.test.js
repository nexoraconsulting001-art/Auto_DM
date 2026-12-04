// tools/stryker: the parts the mutation workflow runs, and the summary tools/stryker-results.mjs writes from their reports.
import test from 'node:test';
import assert from 'node:assert/strict';
import { AREAS, PARTS, resolvePart, selectParts } from '../../tools/stryker/parts.mjs';
import { countMutants, renderSummary, score, survivors } from '../../tools/stryker/report.mjs';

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
