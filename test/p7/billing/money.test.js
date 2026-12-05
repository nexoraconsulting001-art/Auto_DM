// The arithmetic of Bhava's invoices in whole paise (PRD 5.12, F-54): no rounding drift, lines always add up to the total,
// and credit notes, however split, never give back more tax than was charged.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { apportion, creditLines, isIntraState, rupees, taxedLine, totalsOf } from '../../../src/modules/billing/money.js';

const rand = (() => {
  let seed = 7;
  return (max) => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed % max;
  };
})();

test('every line is whole paise; same state is CGST plus SGST in equal halves, another is IGST; totals are the sum of lines', () => {
  for (let i = 0; i < 2000; i++) {
    const gross = rand(10_000_000);
    const discount = rand(gross + 1);
    const intra = i % 2 === 0;
    const line = taxedLine({ kind: 'addon', code: 'x', description: 'x', grossPaise: gross, discountPaise: discount, rateBp: 1800, sellerState: '29', placeOfSupply: intra ? '29' : '07' });
    for (const key of ['taxablePaise', 'cgstPaise', 'sgstPaise', 'igstPaise', 'totalPaise']) assert.ok(Number.isSafeInteger(line[key]) && line[key] >= 0, key);
    assert.equal(line.taxablePaise, gross - discount);
    assert.equal(line.totalPaise, line.taxablePaise + line.cgstPaise + line.sgstPaise + line.igstPaise);
    if (intra) assert.ok(line.cgstPaise === line.sgstPaise && line.igstPaise === 0);
    else assert.ok(line.cgstPaise === 0 && line.sgstPaise === 0);
  }
  assert.throws(() => taxedLine({ kind: 'addon', code: 'x', description: 'x', grossPaise: 10.5, rateBp: 1800 }), /whole paise/);
  assert.throws(() => taxedLine({ kind: 'addon', code: 'x', description: 'x', grossPaise: 100, discountPaise: 101, rateBp: 1800 }), /discount/);
  const lines = [1, 2, 3, 4, 5].map((k) => taxedLine({ kind: 'addon', code: 'x', description: 'x', grossPaise: 333 * k, rateBp: 1800, sellerState: '29', placeOfSupply: '29' }));
  const totals = totalsOf(lines);
  assert.equal(totals.totalPaise, lines.reduce((s, l) => s + l.totalPaise, 0), 'tax per line, summed: never computed again on the total');
});

test('apportion splits exactly; credit notes in many parts give back exactly the tax charged, never more', () => {
  for (let i = 0; i < 300; i++) {
    const weights = Array.from({ length: 1 + rand(6) }, () => rand(100_000));
    const total = weights.reduce((a, b) => a + b, 0);
    const amount = rand(total + 1);
    const parts = apportion(amount, weights);
    assert.equal(parts.reduce((a, b) => a + b, 0), amount);
    parts.forEach((p, k) => assert.ok(p >= 0 && p <= weights[k]));
  }
  for (const intra of [true, false]) {
    const original = [1, 2, 3].map((k, i) => {
      const l = taxedLine({ kind: 'addon', code: `c${k}`, description: 'x', grossPaise: 49_999 * k + 7, rateBp: 1800, sellerState: '29', placeOfSupply: intra ? '29' : '27' });
      return { position: i + 1, kind: l.kind, code: l.code, description: l.description, sac: '', rate_bp: 1800, taxable_paise: l.taxablePaise, cgst_paise: l.cgstPaise, sgst_paise: l.sgstPaise, igst_paise: l.igstPaise };
    });
    const earlier = [];
    let left = original.reduce((s, l) => s + l.taxable_paise, 0);
    while (left > 0) {
      const amount = Math.min(left, 1 + rand(7777));
      const credit = creditLines({ original, earlier, amountPaise: amount, intra });
      assert.ok(credit);
      assert.equal(credit.reduce((s, l) => s + l.taxablePaise, 0), amount);
      for (const l of credit) earlier.push({ position: l.position, taxable_paise: l.taxablePaise, cgst_paise: l.cgstPaise, sgst_paise: l.sgstPaise, igst_paise: l.igstPaise });
      left -= amount;
    }
    for (const key of ['taxable_paise', 'cgst_paise', 'sgst_paise', 'igst_paise']) {
      assert.equal(earlier.reduce((s, l) => s + l[key], 0), original.reduce((s, l) => s + l[key], 0), `${key}: credited exactly what was charged`);
    }
    assert.equal(creditLines({ original, earlier, amountPaise: 1, intra }), null, 'nothing left to credit');
  }
});

test('a line refuses negative or fractional paise and a discount above it; a discount of the whole line is allowed; the description is cut to 200', () => {
  const base = { kind: 'addon', code: 'x', description: 'x', rateBp: 1800, sellerState: '29', placeOfSupply: '29' };
  assert.throws(() => taxedLine({ ...base, grossPaise: -1 }), /whole paise/);
  assert.throws(() => taxedLine({ ...base, grossPaise: 100, discountPaise: -1 }), /whole paise/);
  assert.throws(() => taxedLine({ ...base, grossPaise: 100, discountPaise: 0.5 }), /whole paise/);
  const free = taxedLine({ ...base, grossPaise: 100, discountPaise: 100 });
  assert.deepEqual([free.taxablePaise, free.cgstPaise, free.sgstPaise, free.igstPaise, free.totalPaise], [0, 0, 0, 0, 0]);
  const long = taxedLine({ ...base, grossPaise: 100, description: 'd'.repeat(300) });
  assert.equal(long.description, 'd'.repeat(200));
  assert.equal(taxedLine({ ...base, grossPaise: 100, description: 42 }).description, '42');
});

test('the tax regime: CGST and SGST only when both states are known and the same', () => {
  assert.equal(isIntraState('29', '29'), true);
  assert.equal(isIntraState('29', '07'), false);
  assert.equal(isIntraState('', ''), false, 'an unknown state is IGST');
  assert.equal(isIntraState(null, null), false);
});

test('apportion: largest remainder first, ties to the earlier weight, nothing to split is all zeros, more than there is throws', () => {
  assert.deepEqual(apportion(3, [1, 2, 7]), [0, 1, 2], 'the larger remainder takes the spare unit');
  assert.deepEqual(apportion(5, [3, 3, 4]), [2, 1, 2], 'a tie goes to the earlier weight');
  assert.deepEqual(apportion(2, [1, 1, 1]), [1, 1, 0]);
  assert.deepEqual(apportion(0, [0, 0]), [0, 0]);
  assert.deepEqual(apportion(0, []), []);
  assert.throws(() => apportion(11, [5, 5]), /more than there is/);
});

test('a part credit note is taxed in the original regime; a line already credited in full gets no line; sac and description carry over', () => {
  const lineOf = (position, l, sac) => ({ position, kind: l.kind, code: l.code, description: l.description, sac, rate_bp: 1800, taxable_paise: l.taxablePaise, cgst_paise: l.cgstPaise, sgst_paise: l.sgstPaise, igst_paise: l.igstPaise });
  const made = (place) => taxedLine({ kind: 'plan', code: 't1', description: 'Plan', grossPaise: 10_000, rateBp: 1800, sellerState: '29', placeOfSupply: place });
  const [intra] = creditLines({ original: [lineOf(1, made('29'), '998314')], amountPaise: 5000, intra: true });
  assert.deepEqual(
    [intra.position, intra.description, intra.sac, intra.taxablePaise, intra.cgstPaise, intra.sgstPaise, intra.igstPaise, intra.totalPaise],
    [1, 'Credit: Plan', '998314', 5000, 450, 450, 0, 5900],
  );
  const [inter] = creditLines({ original: [lineOf(1, made('07'), null)], amountPaise: 5000, intra: false });
  assert.deepEqual([inter.sac, inter.cgstPaise, inter.sgstPaise, inter.igstPaise, inter.totalPaise], ['', 0, 0, 900, 5900]);

  const original = [lineOf(1, made('29'), ''), lineOf(2, made('29'), '')];
  const earlier = [{ position: 1, taxable_paise: 10_000, cgst_paise: 900, sgst_paise: 900, igst_paise: 0 }];
  const rest = creditLines({ original, earlier, amountPaise: 100, intra: true });
  assert.equal(rest.length, 1, 'the fully credited line has nothing left and gets no line');
  assert.equal(rest[0].position, 2);
  assert.equal(creditLines({ original, earlier, amountPaise: 0, intra: true }), null, 'a credit of nothing is refused');
  assert.equal(creditLines({ original, earlier, amountPaise: 10_001, intra: true }), null, 'more than is left is refused');
  const whole = creditLines({ original, earlier, amountPaise: 10_000, intra: true });
  assert.deepEqual([whole[0].cgstPaise, whole[0].sgstPaise, whole[0].totalPaise], [900, 900, 11_800], 'the rest of a line gives back exactly its tax');
});

test('rupees for a document: Indian grouping, two decimals, a minus sign before Rs.', () => {
  assert.equal(rupees(12_345_678), 'Rs. 1,23,456.78');
  assert.equal(rupees(5), 'Rs. 0.05');
  assert.equal(rupees(0), 'Rs. 0.00');
  assert.equal(rupees(-150), '-Rs. 1.50');
  assert.equal(rupees('99'), 'Rs. 0.99');
});
