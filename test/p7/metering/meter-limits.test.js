// The DM meter's edges (PRD 5.12: F-81, F-82, F-112): what record() refuses, which key and month a send counts under, the
// hold at exactly the allowance with DMs already on their way, how many held DMs go back when there is room for only some,
// and an allowance that is switched off or unlimited. Direct calls on the meter, on the shared test database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DM_LIMIT_REASON } from '../../../src/contracts/billing.js';
import { createMeter, monthBounds, previousMonth } from '../../../src/modules/usage/meter.js';
import { createNotify } from '../../../src/modules/notifications/index.js';
import { MINUTE, world } from '../../p1/compliance/support.js';

const limitTo = (w, limit, enabled = true) => w.inBusiness(() => w.platform.entitlements.setOverride('dms.monthly', { enabled, limit }));
const meterFor = (w, extra = {}) => createMeter({ db: w.db, config: { usageNow: w.clock.now, ...extra.config }, notify: extra.notify ?? null, compliance: extra.compliance ?? null });
const ask = (w, meter, purpose = 'trigger') => w.inBusiness(() => meter.hasDmsLeft({ channel: 'instagram', kind: 'private_reply', purpose }));
let serial = 0;

/** An outbound job of this business, written as the gate leaves it (sending, claimed, sent and not yet counted, or held). */
async function job(w, { status, minutesAgo = 0, locked = false, sentMinutesAgo = null, expiresInMinutes = 60 * 24, reason = status === 'held' ? DM_LIMIT_REASON : '' }) {
  const t = w.clock.t;
  const [row] = await w.inTenant(
    `INSERT INTO outbound_jobs (tenant_id, channel, ig_user_id, kind, purpose, idempotency_key, status, reason, expires_at, run_at, locked_by, lease_until, sent_at)
     VALUES ($1, 'instagram', $2, 'private_reply', 'trigger', $3, $4, $5, $6::timestamptz, $7::timestamptz, $8, $9::timestamptz, $10::timestamptz) RETURNING id`,
    [w.tenant.id, w.igUserId, `meter-limits-${++serial}`, status, reason, new Date(t + expiresInMinutes * MINUTE), new Date(t - minutesAgo * MINUTE),
      locked ? 'worker-1' : null, locked ? new Date(t + MINUTE) : null, sentMinutesAgo === null ? null : new Date(t - sentMinutesAgo * MINUTE)],
  );
  return Number(row.id);
}
const statusOf = async (w, id) => (await w.inTenant('SELECT status FROM outbound_jobs WHERE tenant_id = $1 AND id = $2', [w.tenant.id, id]))[0].status;
const used = (w, meter, quantity) => w.inBusiness(() => meter.record({ meter: 'dms', quantity, key: `used-${++serial}` }));

test('months in India and the month before: midnight IST, and January goes back to December of the year before', () => {
  assert.deepEqual(monthBounds('2026-11-01'), { start: new Date('2026-10-31T18:30:00.000Z'), end: new Date('2026-11-30T18:30:00.000Z') });
  assert.deepEqual(monthBounds('2026-12-01').end, new Date('2026-12-31T18:30:00.000Z'));
  assert.equal(previousMonth('2026-01-01'), '2025-12-01');
  assert.equal(previousMonth('2026-11-01'), '2026-10-01');
  assert.equal(previousMonth('2026-10-01'), '2026-09-01');
});

test('record() refuses what is not a count, a cost, a key or a time; the largest count is allowed', async () => {
  const w = await world();
  const meter = meterFor(w);
  const record = (args) => w.inBusiness(() => meter.record({ meter: 'ai_units', key: `k-${++serial}`, ...args }));
  await assert.rejects(() => record({ quantity: 0 }), /whole number above 0/);
  await assert.rejects(() => record({ quantity: -1 }), /whole number above 0/);
  await assert.rejects(() => record({ quantity: 2_147_483_648 }), /whole number above 0/);
  assert.equal(await record({ quantity: 2_147_483_647 }), true, 'the largest count a row holds');
  await assert.rejects(() => record({ costPaise: -1 }), /whole paise/);
  await assert.rejects(() => record({ costPaise: 1.5 }), /whole paise/);
  for (const key of ['', ' lead', 'trail ', 'two words', 'x'.repeat(121), 42, null]) {
    await assert.rejects(() => w.inBusiness(() => meter.record({ meter: 'ai_units', key })), /idempotency key/, JSON.stringify(key));
  }
  assert.equal(await record({ key: 'x'.repeat(120) }), true, '120 characters is a key');
  await assert.rejects(() => record({ at: 'not a time' }), /needs a time/);
  const [row] = await w.inTenant(`SELECT used::bigint AS used, cost_paise::int AS cost FROM usage_months WHERE tenant_id = $1 AND meter = 'ai_units'`, [w.tenant.id]);
  assert.deepEqual([Number(row.used), row.cost], [2_147_483_648, 0], 'only the two good ones counted');
});

test('a send counts under its own dm: key when it has one, its job otherwise, in the month it was sent, and only a DM may alert', async () => {
  const w = await world();
  const notify = createNotify({ db: w.db, providers: {}, config: {} });
  const meter = meterFor(w, { notify, config: { usageCostPaise: { whatsapp_messages: 50 } } });
  await limitTo(w, 4);
  const base = { tenantId: w.tenant.id, channel: 'instagram', kind: 'private_reply', purpose: 'trigger', at: new Date(w.clock.t) };
  const accept = (extra) => w.inBusiness(() => meter.accepted({ ...base, ...extra }));
  assert.equal(await accept({ jobId: 1, key: 'dm:77' }), true);
  assert.equal(await accept({ jobId: 2, key: 'dm:2x' }), true);
  assert.equal(await accept({ jobId: 3, key: 'xdm:3' }), true);
  assert.equal(await accept({ jobId: 4, key: 'dm:' }), true);
  assert.equal(await accept({ jobId: 77, key: 7 }), false, 'job 77 is the same send as the key dm:77: counted once');
  const keys = await w.inTenant(`SELECT idempotency_key FROM usage_events WHERE tenant_id = $1 AND meter = 'dms' ORDER BY id`, [w.tenant.id]);
  assert.deepEqual(keys.map((k) => k.idempotency_key), ['dm:77', 'dm:2', 'dm:3', 'dm:4']);
  const alerts = () => w.inTenant(`SELECT kind FROM notification_events WHERE tenant_id = $1 AND kind LIKE 'dm.usage_%' ORDER BY id`, [w.tenant.id]);
  assert.deepEqual((await alerts()).map((a) => a.kind), ['dm.usage_100'], '4 of 4: the count that crossed the line tells the owner');

  // WhatsApp at its unit cost, never alerting; a send of October counts in October.
  assert.equal(await accept({ jobId: 5, channel: 'whatsapp', kind: 'dm' }), true);
  assert.equal(await accept({ jobId: 6, at: new Date('2026-10-15T10:00:00.000Z') }), true);
  const months = await w.inTenant(`SELECT meter, to_char(month, 'YYYY-MM-DD') AS month, used::int AS used, cost_paise::int AS cost FROM usage_months WHERE tenant_id = $1 ORDER BY month, meter`, [w.tenant.id]);
  assert.deepEqual(months.map((m) => [m.meter, m.month, m.used, m.cost]), [['dms', '2026-10-01', 1, 0], ['dms', '2026-11-01', 4, 0], ['whatsapp_messages', '2026-11-01', 1, 50]]);
  assert.equal((await alerts()).length, 1);
  assert.equal(await accept({ jobId: 8, purpose: 'test' }), false, 'a test send is never counted');
});

test('the hold at the allowance counts the DMs on their way: sending, claimed, and sent in the last 15 minutes but not yet counted', async () => {
  const w = await world();
  const meter = meterFor(w);
  await limitTo(w, 2);
  await used(w, meter, 1);
  assert.equal(await ask(w, meter), true, '1 of 2 and nothing on its way: one more fits');
  await job(w, { status: 'sent', sentMinutesAgo: 20 });
  await job(w, { status: 'queued' });
  assert.equal(await ask(w, meter), true, 'a send older than 15 minutes is the reconcile job\'s, and an unclaimed job is not on its way');
  await job(w, { status: 'sent', sentMinutesAgo: 5 });
  assert.equal(await ask(w, meter), true, '1 used and 1 on its way: the asking worker\'s own job is that one');
  await job(w, { status: 'sending' });
  assert.equal(await ask(w, meter), false, '1 used and 2 on their way is past 2');

  const other = await world();
  const m2 = meterFor(other);
  await limitTo(other, 3);
  await used(other, m2, 1);
  await job(other, { status: 'queued', locked: true });
  await job(other, { status: 'sending' });
  assert.equal(await ask(other, m2), true, 'exactly at the allowance still goes');
  await job(other, { status: 'sent', sentMinutesAgo: 1 });
  assert.equal(await ask(other, m2), false);
});

test('release() is told yes only when every held DM fits with what is used and on its way', async () => {
  const w = await world();
  const meter = meterFor(w);
  await limitTo(w, 4);
  await used(w, meter, 1);
  await job(w, { status: 'sending' });
  await job(w, { status: 'held' });
  await job(w, { status: 'held' });
  await job(w, { status: 'held', expiresInMinutes: -1 });
  assert.equal(await ask(w, meter, 'release'), true, '1 used, 1 on its way and 2 held (an expired one takes no room): exactly 4');
  await job(w, { status: 'held' });
  assert.equal(await ask(w, meter, 'release'), false, 'three held do not all fit');
  assert.equal(await ask(w, meter), true, 'an ordinary send still has room for one');
});

test('held DMs go back oldest first, as many as fit; all of them through the gate when they all fit', async () => {
  const w = await world();
  const calls = [];
  const compliance = { releaseDmLimit: async () => { calls.push('all'); return 'gate'; } };
  const meter = meterFor(w, { compliance });
  assert.equal(await w.inBusiness(() => meterFor(w).releaseRoom()), 0, 'no gate, nothing to release with');
  await limitTo(w, 5);
  assert.equal(await w.inBusiness(() => meter.releaseRoom()), 0, 'nothing held');
  await used(w, meter, 2);
  await job(w, { status: 'sending' });
  const held = [await job(w, { status: 'held', minutesAgo: 3 }), await job(w, { status: 'held', minutesAgo: 9 }), await job(w, { status: 'held', minutesAgo: 6 })];
  assert.equal(await w.inBusiness(() => meter.releaseRoom()), 2, '5 less 2 used less 1 on its way: room for two');
  assert.deepEqual(await Promise.all(held.map((id) => statusOf(w, id))), ['held', 'queued', 'queued'], 'the two oldest');
  assert.deepEqual(calls, []);

  const full = await world();
  const fullMeter = meterFor(full, { compliance });
  await limitTo(full, 3);
  await used(full, fullMeter, 3);
  await job(full, { status: 'held' });
  assert.equal(await full.inBusiness(() => fullMeter.releaseRoom()), 0, 'no room');
  await limitTo(full, 4);
  assert.equal(await full.inBusiness(() => fullMeter.releaseRoom()), 'gate', 'room for exactly the one held: the gate puts it back');
  await limitTo(full, null);
  assert.equal(await full.inBusiness(() => fullMeter.releaseRoom()), 'gate', 'no limit: all of them');
  assert.deepEqual(calls, ['all', 'all']);
});

test('an allowance switched off is 0, an unlimited one has no packs on it, and the view keeps the month row\'s figures current', async () => {
  const w = await world();
  const meter = meterFor(w);
  await limitTo(w, 100, false);
  assert.equal(await ask(w, meter), false, 'switched off: no DMs at all, whatever the limit says');
  assert.equal((await w.inBusiness(() => meter.view())).meters[0].allowance, 0);

  await w.inTenant(
    `INSERT INTO subscription_items (tenant_id, addon_code, kind, quantity, unit_price_paise, cycle, starts_at, created_by, request_key, granted_at) VALUES ($1, 'dm_pack', 'pack', 1, 29900, 'monthly', $2::timestamptz, 'user:1', $3, $2::timestamptz)`,
    [w.tenant.id, new Date(w.clock.t - MINUTE), `pack-${++serial}-request`],
  );
  await limitTo(w, null);
  await used(w, meter, 50);
  let dms = (await w.inBusiness(() => meter.view())).meters[0];
  assert.deepEqual([dms.included, dms.packUnits, dms.allowance], [null, 0, null], 'no limit: a pack adds nothing');
  assert.equal(await ask(w, meter), true);

  const figures = async () => (await w.inTenant(`SELECT included, pack_units::int AS pack_units, packs::int AS packs FROM usage_months WHERE tenant_id = $1 AND meter = 'dms'`, [w.tenant.id]))[0];
  await limitTo(w, 300);
  dms = (await w.inBusiness(() => meter.view())).meters[0];
  assert.deepEqual([dms.included, dms.packUnits, dms.allowance], [300, 10_000, 10_300]);
  const f = await figures();
  assert.deepEqual([Number(f.included), f.pack_units, f.packs], [300, 10_000, 1], 'the month row shows the allowance it was read with');
  await limitTo(w, 200);
  await w.inBusiness(() => meter.view());
  assert.equal(Number((await figures()).included), 200, 'and follows a change at once');
});

test('alerts: no notifier, or no month row yet, sends nothing', async () => {
  const w = await world();
  await limitTo(w, 1);
  assert.deepEqual(await w.inBusiness(() => meterFor(w).checkAlerts()), []);
  const notify = createNotify({ db: w.db, providers: {}, config: {} });
  assert.deepEqual(await w.inBusiness(() => meterFor(w, { notify }).checkAlerts()), [], 'nothing used this month');
  const view = await w.inBusiness(() => meterFor(w).view());
  assert.equal(view.month, '2026-11-01');
  assert.deepEqual([view.meters[0].used, view.meters[0].allowance], [0, 1]);
});
