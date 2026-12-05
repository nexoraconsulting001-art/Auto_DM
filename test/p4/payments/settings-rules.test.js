// Payment settings at their edges (PRD 9.6): the advance split and KYC readings, every option check at its boundary, what
// checkout offers at the exact cap, PIN, return count and gateway minimum, KYC that never moves back, which account a call
// to the gateway uses, and an OAuth return that does not check out.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { changeOrder } from '../../../src/modules/orders/state.js';
import { advanceSplit, kycStatusOf } from '../../../src/modules/payments/settings.js';
import { openWorld } from './support.js';

const modes = (quote) => Object.fromEntries(quote.paymentModes.map((m) => [m.mode, m.available ? 'yes' : m.reason]));

test('the advance is a fixed amount or a share in hundredths of a percent, at least a rupee, and never the whole order', () => {
  assert.deepEqual(advanceSplit({ advanceKind: 'fixed', advanceValue: 100 }, 1000), { advancePaise: 100, balancePaise: 900 });
  assert.equal(advanceSplit({ advanceKind: 'fixed', advanceValue: 99 }, 1000), null, 'less than a rupee');
  assert.equal(advanceSplit({ advanceKind: 'fixed', advanceValue: 999 }, 1000).balancePaise, 1);
  assert.equal(advanceSplit({ advanceKind: 'fixed', advanceValue: 1000 }, 1000), null, 'nothing left for the door');
  assert.deepEqual(advanceSplit({ advanceKind: 'percent', advanceValue: 2500 }, 80000), { advancePaise: 20000, balancePaise: 60000 });
  assert.deepEqual(advanceSplit({ advanceKind: 'percent', advanceValue: 3333 }, 1001), { advancePaise: 334, balancePaise: 667 }, 'rounded to the paisa');
  assert.equal(advanceSplit({ advanceKind: 'percent', advanceValue: 1000 }, 989), null, '10% of ₹9.89 is under a rupee');
  assert.deepEqual(advanceSplit({ advanceKind: 'percent', advanceValue: 1000 }, 995), { advancePaise: 100, balancePaise: 895 }, '10% of ₹9.95 rounds up to a rupee');
  assert.equal(advanceSplit({ advanceKind: 'fixed', advanceValue: 150.5 }, 1000), null, 'not whole paise');
});

test('the gateway’s account status is read as ours; anything unknown keeps online payment off', () => {
  assert.equal(kycStatusOf('activated'), 'verified');
  for (const s of ['created', 'under_review', 'needs_clarification']) assert.equal(kycStatusOf(s), 'pending', s);
  for (const s of ['rejected', 'suspended']) assert.equal(kycStatusOf(s), 'rejected', s);
  assert.equal(kycStatusOf('mystery'), 'pending');
  assert.equal(kycStatusOf(undefined), 'pending');
});

test('payment settings: option checks at their edges, checkout at its edges, KYC, credentials and the OAuth return', async (t) => {
  const world = await openWorld(t);
  const { shop } = world;
  const settings = (fn) => shop.run((p) => fn(p.settings));
  const update = (patch) => settings((s) => s.updateOptions(patch, 'user:1'));
  const refusedField = (patch, field) => assert.rejects(update(patch), (err) => err.code === 'validation_failed' && Object.hasOwn(err.fields ?? {}, field), JSON.stringify(patch));
  const audits = async () => shop.sql(`SELECT details FROM audit_log WHERE tenant_id = $1 AND action = 'payment_settings.change' ORDER BY id`, [shop.tenant.id]);

  await t.test('each option is checked at its edge; unknown and missing fields change nothing and are not audited', async () => {
    await refusedField({ partAdvance: true, advanceKind: 'percent', advanceValue: 0 }, 'advanceValue');
    await refusedField({ partAdvance: true, advanceKind: 'percent', advanceValue: 9901 }, 'advanceValue');
    assert.equal((await update({ partAdvance: true, advanceKind: 'percent', advanceValue: 1 })).advanceValue, 1);
    assert.equal((await update({ partAdvance: true, advanceKind: 'percent', advanceValue: 9900 })).advanceValue, 9900);
    await refusedField({ partAdvance: true, advanceKind: 'fixed', advanceValue: 99 }, 'advanceValue');
    assert.equal((await update({ partAdvance: true, advanceKind: 'fixed', advanceValue: 100 })).advanceValue, 100);
    // Part advance off: its value is not checked.
    assert.equal((await update({ partAdvance: false, advanceKind: 'fixed', advanceValue: 5 })).partAdvance, false);
    await refusedField({ codMaxOrderPaise: 0 }, 'codMaxOrderPaise');
    assert.equal((await update({ codMaxOrderPaise: 1 })).codMaxOrderPaise, 1);
    assert.equal((await update({ codMaxOrderPaise: null })).codMaxOrderPaise, null, 'no cap');
    await refusedField({ codPincodes: ['411001', '41100'] }, 'codPincodes');
    assert.deepEqual((await update({ codPincodes: ['560001', '411001', '560001'] })).codPincodes, ['560001', '411001']);

    const before = (await audits()).length;
    const same = await update({ secretColumn: true, upi: undefined });
    assert.equal(same.upi, true);
    assert.equal((await audits()).length, before, 'nothing to change: not audited');
    await update({ wallet: false, holdMinutes: 45, unknown: 1 });
    const last = (await audits()).at(-1);
    assert.deepEqual(last.details.fields, ['wallet', 'holdMinutes']);
    const now = await settings((s) => s.options());
    assert.deepEqual([now.wallet, now.holdMinutes, now.onlineReady], [false, 45, false]);
    await update({ wallet: true, holdMinutes: 30, codPincodes: [] });
  });

  await t.test('checkout offers online payment only once the account can take money, from a rupee, and with a way to pay on', async () => {
    let quote = await settings((s) => s.checkout({ orderPaise: 50000 }));
    assert.equal(modes(quote).prepaid, 'Online payment isn’t available at this store right now.', 'no linked account yet');
    await shop.payReady();
    quote = await settings((s) => s.checkout({ orderPaise: 50000 }));
    assert.equal(modes(quote).prepaid, 'yes');
    assert.deepEqual(quote.methods, { upi: true, card: true, netbanking: true, wallet: true });
    assert.equal(quote.holdMinutes, 30);
    assert.equal(modes(await settings((s) => s.checkout({ orderPaise: 100 }))).prepaid, 'yes', 'exactly a rupee');
    assert.equal(modes(await settings((s) => s.checkout({ orderPaise: 99 }))).prepaid, 'Online payment needs an order of at least ₹1.');
    assert.equal(modes(await settings((s) => s.checkout({ orderPaise: 0 }))).prepaid, 'yes', 'nothing to pay is confirmed when placed');

    for (const keep of ['upi', 'card', 'netbanking', 'wallet']) {
      await update({ upi: keep === 'upi', card: keep === 'card', netbanking: keep === 'netbanking', wallet: keep === 'wallet' });
      assert.equal(modes(await settings((s) => s.checkout({ orderPaise: 50000 }))).prepaid, 'yes', `only ${keep} on`);
    }
    await update({ upi: false, card: false, netbanking: false, wallet: false, partAdvance: true, advanceKind: 'fixed', advanceValue: 10000 });
    quote = await settings((s) => s.checkout({ orderPaise: 50000 }));
    assert.equal(modes(quote).prepaid, 'Online payment isn’t available at this store right now.', 'every way to pay switched off');
    assert.equal(modes(quote).part_advance, 'Online payment isn’t available at this store right now.');
    assert.equal(quote.advance, null);
    await update({ upi: true, card: true, netbanking: true, wallet: true, partAdvance: false });
  });

  await t.test('cash at the door: up to the cap exactly, only at the store’s PINs, and not after as many returns as the store allows', async () => {
    assert.equal(modes(await settings((s) => s.checkout({ orderPaise: 50000 }))).cod, 'Cash on delivery isn’t offered by this store.');
    assert.equal(modes(await settings((s) => s.checkout({ orderPaise: 50000 }))).part_advance, 'Paying part in advance isn’t offered by this store.');
    await update({ cod: true, codMaxOrderPaise: 50000, codFeePaise: 2500, partAdvance: true, advanceKind: 'fixed', advanceValue: 10000 });
    let quote = await settings((s) => s.checkout({ orderPaise: 50000, pincode: '411001' }));
    assert.deepEqual(modes(quote), { prepaid: 'yes', cod: 'yes', part_advance: 'yes' }, 'at the cap');
    assert.equal(quote.codFeePaise, 2500);
    assert.deepEqual(quote.advance, { advancePaise: 10000, balancePaise: 40000 });
    quote = await settings((s) => s.checkout({ orderPaise: 50001, pincode: '411001' }));
    assert.equal(modes(quote).cod, 'Cash on delivery is available on orders up to ₹500.');
    assert.equal(modes(quote).part_advance, 'Cash on delivery is available on orders up to ₹500.');
    assert.equal(quote.advance, null);
    assert.equal(modes(await settings((s) => s.checkout({ orderPaise: 10000, pincode: '411001' }))).part_advance, 'This order is too small to pay part in advance.');

    await update({ codPincodes: ['411001'] });
    assert.equal(modes(await settings((s) => s.checkout({ orderPaise: 30000, pincode: '411001' }))).cod, 'yes');
    assert.equal(modes(await settings((s) => s.checkout({ orderPaise: 30000, pincode: '560001' }))).cod, 'Cash on delivery isn’t available at this PIN code.');
    await update({ codPincodes: [], codBlockRtoCount: 2 });

    const phone = '+919811155544';
    const returned = async () => {
      const order = await shop.placeOrder({ mode: 'cod', phone });
      await shop.inTenant(() => world.db.tx(async (tx) => {
        await changeOrder(tx, order.id, { payment: 'cod_due', fulfilment: 'new', actor: 'shopper' });
        await changeOrder(tx, order.id, { fulfilment: 'shipped', actor: 'user:1' });
        await changeOrder(tx, order.id, { fulfilment: 'rto_initiated', actor: 'webhook:courier' });
      }));
    };
    await returned();
    assert.equal(modes(await settings((s) => s.checkout({ orderPaise: 30000, pincode: '411001', phone }))).cod, 'yes', 'one return of the two allowed');
    await returned();
    quote = await settings((s) => s.checkout({ orderPaise: 30000, pincode: '411001', phone }));
    assert.equal(modes(quote).cod, 'Cash on delivery isn’t available for this order. Please pay online.');
    assert.equal(modes(quote).part_advance, 'Cash on delivery isn’t available for this order. Please pay online.', 'the balance is cash at the door too');
    assert.equal(modes(await settings((s) => s.checkout({ orderPaise: 30000, pincode: '411001', phone: '' }))).cod, 'yes', 'no phone typed yet: not checked');
    await update({ cod: false, partAdvance: false, codBlockRtoCount: null, codMaxOrderPaise: null });
  });

  await t.test('a call to the gateway uses the payment’s own account, and refuses when the store has none of that kind', async () => {
    const managed = await settings((s) => s.credentials('managed'));
    assert.equal(managed.accountRef, shop.linkedAccount);
    assert.deepEqual(managed.account, { linkedAccountId: shop.linkedAccount });
    const older = await settings((s) => s.credentials('managed', { accountRef: 'acc_OlderAccount01' }));
    assert.equal(older.accountRef, 'acc_OlderAccount01', 'an older order keeps its account');
    await assert.rejects(settings((s) => s.credentials('own')), { code: 'conflict', reason: 'online_unavailable' });
    assert.equal(await settings((s) => s.ready('own')), false);
    assert.equal(await settings((s) => s.ready()), true);
    assert.equal(await settings((s) => s.effectiveMode()), 'managed');
    await assert.rejects(settings((s) => s.setMode('own', 'user:1')), { code: 'conflict' });
    assert.equal((await settings((s) => s.account())).mode, 'managed', 'refused: unchanged');

    const other = await world.secondBusiness();
    await assert.rejects(other.run((p) => p.settings.credentials('managed')), { code: 'conflict', reason: 'online_unavailable' });
    assert.equal(await other.run((p) => p.settings.ready()), false);
  });

  await t.test('an OAuth return is taken only with this server’s unexpired, untampered state and a sensible code', async () => {
    const [owner] = await shop.sql(`SELECT id FROM users WHERE tenant_id = $1 AND role = 'owner'`, [shop.tenant.id]);
    const { url } = await settings((s) => s.connectUrl({ id: owner.id }));
    const state = new URL(url).searchParams.get('state');
    const complete = (body) => shop.run((p) => p.settings.completeOauth(body));
    for (const bad of [undefined, '', 'abc', `${state}x`, `x${state}`, state.split('.')[0], `.${state.split('.')[1]}`]) {
      assert.deepEqual(await complete({ state: bad, code: 'code_1' }), { ok: false, reason: 'state' }, String(bad));
    }
    assert.deepEqual(await complete({ state, code: '' }), { ok: false, reason: 'state' });
    assert.deepEqual(await complete({ state, code: 12345 }), { ok: false, reason: 'state' });
    assert.deepEqual(await complete({ state, code: 'c'.repeat(501) }), { ok: false, reason: 'state' }, 'a code that long is not one');
    const unknown = await complete({ state, code: 'c'.repeat(500) });
    assert.deepEqual(unknown, { ok: false, reason: 'exchange', tenantId: shop.tenant.id }, 'a code the gateway does not know');
    // A state signed for another business id that is not a business: refused.
    const [payload, mac] = state.split('.');
    const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(payload, 'base64url').toString()), t: 0 })).toString('base64url');
    assert.deepEqual(await complete({ state: `${forged}.${mac}`, code: 'code_1' }), { ok: false, reason: 'state' });
    assert.equal((await settings((s) => s.account())).ownConnection, 'none');
  });

  await t.test('KYC moves with the gateway but a late “under review” never undoes verified', async () => {
    const kyc = (status) => settings((s) => s.setKyc(status));
    assert.deepEqual(await kyc('activated'), { changed: false, status: 'verified' });
    assert.deepEqual(await kyc('under_review'), { changed: false, status: 'verified' });
    assert.equal(await settings((s) => s.ready()), true);
    assert.deepEqual(await kyc('suspended'), { changed: true, status: 'rejected' });
    assert.equal(await settings((s) => s.ready()), false, 'a suspended account takes no money');
    assert.deepEqual(await kyc('rejected'), { changed: false, status: 'rejected' });
    assert.deepEqual(await kyc('needs_clarification'), { changed: true, status: 'pending' });
    assert.deepEqual(await kyc('activated'), { changed: true, status: 'verified' });
    const trail = await shop.sql(`SELECT details FROM audit_log WHERE tenant_id = $1 AND action = 'payment_account.kyc' ORDER BY id`, [shop.tenant.id]);
    assert.deepEqual(trail.slice(-3).map((r) => [r.details.from, r.details.to]), [['verified', 'rejected'], ['rejected', 'pending'], ['pending', 'verified']]);
  });
});
