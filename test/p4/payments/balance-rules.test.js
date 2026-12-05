// The seller's balance with Bhava (M-4) at its edges: what a movement may be, posting once per (kind, ref), what a refund
// leaves owed in each reversal state, a late reversal credited only against a shortfall, how much a transfer is cut and the
// rupee Route needs, the alert when Bhava holds the seller's money, and the balance as the seller reads it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { balanceOver, deductFromTransfer, lockBalance, postBalance, postLateReversal, postRefundShortfall } from '../../../src/modules/payments/balance.js';
import { openWorld } from './support.js';

test('the seller balance: movements, refund shortfalls, late reversals, transfer cuts and the seller’s view', async (t) => {
  const world = await openWorld(t);
  const shop = await world.secondBusiness('ledger-shop');
  const inTx = (fn) => shop.inTenant(() => world.db.tx(fn));
  const post = (movement) => inTx((tx) => postBalance(tx, { actor: 'test', ...movement }));
  const balance = () => inTx((tx) => lockBalance(tx));
  const view = (opts) => shop.run((p) => p.balance.view(opts));
  const managed = { id: 501, mode: 'managed', purpose: 'full' };
  const refundRow = (fields) => ({ id: 900, order_id: 77, amount_paise: 10000, status: 'processed', reversal_status: 'reversed', reversal_paise: 0, ...fields });

  await t.test('a movement is a known kind and a whole, non-zero number of paise', async () => {
    await assert.rejects(post({ kind: 'gift', amountPaise: -100, ref: 'x:1' }), /Unknown seller balance kind/);
    for (const bad of [0, 1.5, 'abc', Number.MAX_SAFE_INTEGER + 2]) await assert.rejects(post({ kind: 'refund_shortfall', amountPaise: bad, ref: 'x:1' }), /whole, non-zero/, String(bad));
    assert.equal(await balance(), 0);
    const fresh = await view();
    assert.deepEqual([fresh.balance, fresh.owedPaise, fresh.heldPaise, fresh.items, fresh.nextCursor], [{ amountPaise: 0, owedTo: 'business' }, 0, 0, [], null]);
  });

  await t.test('what a processed managed refund leaves owed, for each state of its reversal', async () => {
    assert.equal(await inTx((tx) => postRefundShortfall(tx, { refund: refundRow({ reversal_paise: 10000 }), payment: managed })), null, 'all of it came back');
    assert.equal(await inTx((tx) => postRefundShortfall(tx, { refund: refundRow({ reversal_status: 'pending' }), payment: managed })), null, 'still waiting');
    assert.equal(await inTx((tx) => postRefundShortfall(tx, { refund: refundRow({ reversal_status: 'none' }), payment: managed })), null);
    assert.equal(await inTx((tx) => postRefundShortfall(tx, { refund: refundRow({ status: 'requested' }), payment: managed })), null, 'not processed');
    assert.equal(await inTx((tx) => postRefundShortfall(tx, { refund: refundRow(), payment: { ...managed, mode: 'own' } })), null, 'the seller’s own account');
    assert.equal(await inTx((tx) => postRefundShortfall(tx, { refund: refundRow(), payment: { ...managed, purpose: 'duplicate' } })), null, 'never sent to the seller');
    assert.equal(await balance(), 0);

    const short = await inTx((tx) => postRefundShortfall(tx, { refund: refundRow({ id: 901, reversal_paise: 9764 }), payment: managed, actor: 'user:1' }));
    assert.deepEqual([short.created, short.balancePaise], [true, -236], 'the fee kept by the gateway is owed');
    const again = await inTx((tx) => postRefundShortfall(tx, { refund: refundRow({ id: 901, reversal_paise: 9764 }), payment: managed }));
    assert.deepEqual([again.created, again.balancePaise, again.entryId], [false, -236, short.entryId], 'once per refund');
    const whole = await inTx((tx) => postRefundShortfall(tx, { refund: refundRow({ id: 902, reversal_status: 'recover', reversal_paise: 0 }), payment: managed }));
    assert.equal(whole.balancePaise, -10236, 'nothing could come back: the whole refund');
    const [entry] = await shop.sql(`SELECT * FROM seller_balance_entries WHERE tenant_id = $1 AND ref = 'refund:902'`, [shop.tenant.id]);
    assert.deepEqual([entry.kind, Number(entry.amount_paise), Number(entry.order_id), Number(entry.payment_id), entry.details], ['refund_shortfall', -10000, 77, 501, { refundPaise: 10000, reversedPaise: 0, reversal: 'recover' }]);
    const audits = await shop.sql(`SELECT actor, target, details FROM audit_log WHERE tenant_id = $1 AND action = 'seller_balance.refund_shortfall' ORDER BY id`, [shop.tenant.id]);
    assert.equal(audits.length, 2, 'one audit row per new movement');
    assert.deepEqual([audits[0].actor, audits[0].target, audits[0].details.amountPaise, audits[0].details.balancePaise, audits[0].details.orderId], ['user:1', 'refund:901', -236, -236, 77]);
  });

  await t.test('a late reversal is credited only against a shortfall already written, and only for money that came back', async () => {
    assert.equal(await inTx((tx) => postLateReversal(tx, { refund: refundRow({ id: 903 }), payment: managed, reversedPaise: 5000 })), null, 'no shortfall for that refund');
    assert.equal(await inTx((tx) => postLateReversal(tx, { refund: refundRow({ id: 902 }), payment: managed, reversedPaise: 0 })), null);
    assert.equal(await inTx((tx) => postLateReversal(tx, { refund: refundRow({ id: 902 }), payment: { ...managed, mode: 'own' }, reversedPaise: 5000 })), null);
    assert.equal(await inTx((tx) => postLateReversal(tx, { refund: refundRow({ id: 902, status: 'failed' }), payment: managed, reversedPaise: 5000 })), null);
    const credit = await inTx((tx) => postLateReversal(tx, { refund: refundRow({ id: 902 }), payment: managed, reversedPaise: 9764 }));
    assert.deepEqual([credit.created, credit.balancePaise], [true, -472]);
    assert.equal((await shop.alerts('payment.seller_credit')).length, 0, 'still owed: no money of the seller’s held');
  });

  await t.test('a transfer is cut by what is owed, once, and never below the rupee Route needs', async () => {
    // Owed 472: a 1000 transfer pays it and sends 528.
    let cut = await inTx((tx) => deductFromTransfer(tx, { payment: { id: 601, order_id: 78, transfer_paise: 1000 } }));
    assert.deepEqual(cut, { deductedPaise: 472, transferPaise: 528 });
    assert.equal(await balance(), 0);
    cut = await inTx((tx) => deductFromTransfer(tx, { payment: { id: 602, order_id: 78, transfer_paise: 1000 } }));
    assert.deepEqual(cut, { deductedPaise: 0, transferPaise: 1000 }, 'nothing owed: nothing kept');

    await post({ kind: 'refund_shortfall', amountPaise: -950, ref: 'refund:910' });
    cut = await inTx((tx) => deductFromTransfer(tx, { payment: { id: 603, order_id: 79, transfer_paise: 1000 } }));
    assert.deepEqual(cut, { deductedPaise: 900, transferPaise: 100 }, 'a rupee is left to send; 50 stays owed');
    assert.equal(await balance(), -50);
    cut = await inTx((tx) => deductFromTransfer(tx, { payment: { id: 604, order_id: 79, transfer_paise: 100 } }));
    assert.deepEqual(cut, { deductedPaise: 0, transferPaise: 100 }, 'a transfer of exactly a rupee is not cut below it');
    cut = await inTx((tx) => deductFromTransfer(tx, { payment: { id: 605, order_id: 79, transfer_paise: 120 } }));
    assert.deepEqual(cut, { deductedPaise: 20, transferPaise: 100 }, 'cut only down to a rupee');
    assert.equal(await balance(), -30);
    cut = await inTx((tx) => deductFromTransfer(tx, { payment: { id: 606, order_id: 79, transfer_paise: 1 } }));
    assert.deepEqual(cut, { deductedPaise: 1, transferPaise: 0 }, 'owed whole: nothing is sent');
    cut = await inTx((tx) => deductFromTransfer(tx, { payment: { id: 607, order_id: 79, transfer_paise: 129 } }));
    assert.deepEqual(cut, { deductedPaise: 29, transferPaise: 100 }, 'the rest paid, a rupee left exactly');
    assert.equal(await balance(), 0);
    const [deduction] = await shop.sql(`SELECT * FROM seller_balance_entries WHERE tenant_id = $1 AND ref = 'payment:603'`, [shop.tenant.id]);
    assert.deepEqual([deduction.kind, Number(deduction.amount_paise), deduction.details], ['transfer_deduction', 900, { transferBeforePaise: 1000, transferPaise: 100, owedBeforePaise: 950 }]);
  });

  await t.test('money of the seller’s that Bhava holds is told to ops; the seller reads debits and credits, newest first, by page', async () => {
    const held = await post({ kind: 'late_reversal', amountPaise: 300, ref: 'refund:920' });
    assert.equal(held.balancePaise, 300);
    const [alert] = await shop.alerts('payment.seller_credit');
    assert.deepEqual([alert.audience, alert.severity, alert.target], ['ops', 'warning', 'refund:920']);
    assert.match(alert.message, /holds ₹3 for this seller/);

    const first = await view({ limit: 2 });
    assert.deepEqual([first.balance, first.owedPaise, first.heldPaise], [{ amountPaise: 300, owedTo: 'business' }, 0, 300]);
    assert.equal(first.items.length, 2);
    assert.deepEqual(first.items[0], { ...first.items[0], kind: 'late_reversal', creditPaise: 300, debitPaise: 0, balanceAfter: { amountPaise: 300, owedTo: 'business' }, ref: 'refund:920', orderId: null });
    assert.deepEqual([first.items[1].kind, first.items[1].creditPaise, first.items[1].debitPaise], ['transfer_deduction', 29, 0]);
    assert.ok(first.nextCursor);
    const second = await view({ limit: 2, cursor: first.nextCursor });
    assert.ok(second.items.every((e) => e.id < first.items[1].id), 'the next page is older');
    const shortfall = (await view({ limit: 100 })).items.find((e) => e.ref === 'refund:901');
    assert.deepEqual([shortfall.debitPaise, shortfall.creditPaise, shortfall.balanceAfter, shortfall.orderId], [236, 0, { amountPaise: 236, owedTo: 'bhava' }, 77]);

    // Over a period: opening plus movements is closing.
    const all = await shop.inTenant(() => balanceOver(world.db, { start: new Date(Date.now() - 3_600_000), end: new Date(Date.now() + 60_000) }));
    assert.deepEqual([all.openingPaise, all.closingPaise], [0, 300]);
    assert.equal(all.movementsPaise, 300);
    const none = await shop.inTenant(() => balanceOver(world.db, { start: new Date(Date.now() + 60_000), end: new Date(Date.now() + 120_000) }));
    assert.deepEqual([none.openingPaise, none.closingPaise, none.movements.length], [300, 300, 0], 'a later period opens at the balance');

    // Another business sees none of it.
    const other = await world.shop.run((p) => p.balance.view());
    assert.deepEqual([other.balance.amountPaise, other.items.length], [0, 0]);
  });
});
