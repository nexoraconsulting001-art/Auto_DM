// PROVISIONAL (REPORT-NEW, R28-REPORT-NEW): a business made after a report's period ended was not there for any of it, so it gets
// no weekly or monthly report for that period. One that was there for part of the period still gets its report. The period ends
// at midnight on the business's own clock.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { monthlyDue, weeklyDue } from '../../../src/modules/reports/clock.js';
import { istAt, openWorld } from './support.js';

const IST = 'Asia/Kolkata';
const MONDAY = '2026-11-09';
const FIRST = '2026-12-01';
const iso = (ms) => new Date(ms).toISOString();

test('REPORT-NEW: a business made on Monday after 09:00 gets no weekly report for the week before; one made the week before does', () => {
  const at = istAt(MONDAY, 10, 0);
  assert.equal(weeklyDue(at, IST, { createdAt: iso(istAt(MONDAY, 9, 30)) }), null, 'Made after the report time');
  assert.equal(weeklyDue(at, IST, { createdAt: iso(istAt(MONDAY, 0, 10)) }), null, 'Made on the Monday before 09:00: still after the week ended');
  assert.deepEqual(weeklyDue(at, IST, { createdAt: iso(istAt('2026-11-04', 15, 0)) })?.periodStart, '2026-11-02', 'Made in the middle of the week');
  assert.deepEqual(weeklyDue(at, IST, { createdAt: iso(istAt('2026-11-08', 23, 59)) })?.periodStart, '2026-11-02', 'Made in the last minute of the week');
  assert.deepEqual(weeklyDue(at, IST, { createdAt: iso(istAt('2026-10-20', 9, 0)) })?.periodStart, '2026-11-02', 'Made long before');
  assert.deepEqual(weeklyDue(at, IST)?.periodStart, '2026-11-02', 'No known creation time: not held back');
});

test('REPORT-NEW: a business made on the 1st after 09:00 gets no monthly report for the month before; one made in that month does', () => {
  const at = istAt(FIRST, 10, 0);
  assert.equal(monthlyDue(at, IST, { createdAt: iso(istAt(FIRST, 9, 30)) }), null);
  assert.equal(monthlyDue(at, IST, { createdAt: iso(istAt(FIRST, 0, 0)) }), null, 'Made at the first moment of the 1st');
  assert.deepEqual(monthlyDue(at, IST, { createdAt: iso(istAt('2026-11-30', 23, 59)) })?.periodStart, '2026-11-01');
  assert.deepEqual(monthlyDue(at, IST, { createdAt: iso(istAt('2026-11-25', 12, 0)) })?.periodStart, '2026-11-01');
});

test('REPORT-NEW: the week ends at midnight on the business\'s own clock', () => {
  // Monday 02:00 in India is Sunday 20:30 in UTC: a business in India made then came after its week ended; one in UTC made at
  // the same instant was there for the last hours of its week.
  const made = iso(istAt(MONDAY, 2, 0));
  assert.equal(weeklyDue(istAt(MONDAY, 9, 5), IST, { createdAt: made }), null);
  assert.deepEqual(weeklyDue(Date.parse(`${MONDAY}T09:05:00Z`), 'UTC', { createdAt: made })?.periodStart, '2026-11-02');
  // The 1st at 03:00 in India is the 30th at 21:30 in UTC.
  const madeFirst = iso(istAt(FIRST, 3, 0));
  assert.equal(monthlyDue(istAt(FIRST, 9, 5), IST, { createdAt: madeFirst }), null);
  assert.deepEqual(monthlyDue(Date.parse(`${FIRST}T09:05:00Z`), 'UTC', { createdAt: madeFirst })?.periodStart, '2026-11-01');
});

test('REPORT-NEW: the minute tick queues no weekly report for a business made after the week ended, and one for a business made before', async (t) => {
  const w = await openWorld(t, { at: istAt(MONDAY, 9, 5) });
  const before = await w.addShop();
  const after = await w.addShop();
  await before.sql('UPDATE tenants SET created_at = $2 WHERE id = $1', [before.tenantId, iso(istAt('2026-11-05', 12, 0))]);
  await after.sql('UPDATE tenants SET created_at = $2 WHERE id = $1', [after.tenantId, iso(istAt(MONDAY, 0, 30))]);
  await w.runJobs();
  assert.equal((await before.runs('weekly')).length, 1, 'The business that was there for part of the week gets its report');
  assert.equal((await after.runs('weekly')).length, 0, 'The business made after the week ended gets none');
});
