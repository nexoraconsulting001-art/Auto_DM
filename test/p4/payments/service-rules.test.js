// What the payments service does with each thing the gateway can say, and what it refuses, on one managed business: which
// orders can be paid online, how a payment's events move its row and its order, money taken twice, a capture that does not
// match, money after a cancel, the seller's transfer at its smallest, what Route says about a transfer, and the door's cash.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { changeOrder, holdOrder } from '../../../src/modules/orders/state.js';
import { openWorld } from './support.js';

const gid = (prefix) => `${prefix}_${crypto.randomBytes(7).toString('hex')}`;

test('the payments service: refusals, every gateway event, money taken twice or wrong, transfers and cash at the door', async (t) => {
  const world = await openWorld(t);
  const { shop } = world;
  await shop.repos.settings.update({ store_name: 'Lamp House' });
  const linked = await shop.payReady();
  const apply = (paymentId, gp, actor = 'gateway:razorpay') => shop.run((p) => p.applyGatewayPayment({ paymentId, gp, actor }));
  const inTx = (fn) => shop.inTenant(() => world.db.tx(fn));
  /** An order started online: its payment row id and the gateway order it is paid on. */
  const started = async (totalPaise = 50000, mode = 'prepaid') => {
    const order = await shop.placeOrder({ totalPaise, mode });
    const placed = await shop.start(order.id);
    return { order, paymentId: placed.paymentId, gatewayOrderId: placed.gateway.gatewayOrderId, placed };
  };
  const gp = (gatewayOrderId, fields) => ({ id: gid('pay'), orderId: gatewayOrderId, status: 'captured', amountPaise: 50000, currency: 'INR', method: 'upi', feePaise: 1180, taxPaise: 180, ...fields });
  const alertsFor = async (kind, orderId) => (await shop.alerts(kind)).filter((a) => a.target === `order:${orderId}`);
  const gapsFor = (ref) => shop.sql('SELECT * FROM reconciliation_gaps WHERE tenant_id = $1 AND ref = $2 ORDER BY id', [shop.tenant.id, ref]);

  await t.test('start refuses orders that are not paid online, are too small, held, or no longer pending', async () => {
    await assert.rejects(shop.start(987654), { code: 'not_found' });
    const cod = await shop.placeOrder({ mode: 'cod', totalPaise: 50000 });
    await assert.rejects(shop.start(cod.id), { code: 'conflict', reason: 'not_payable' });

    const tiny = await shop.placeOrder({ totalPaise: 99 });
    await assert.rejects(shop.start(tiny.id), { code: 'conflict', reason: 'not_payable' }, 'less than a rupee is not taken online');
    const rupee = await shop.placeOrder({ totalPaise: 100 });
    assert.equal((await shop.start(rupee.id)).gateway.amountPaise, 100, 'exactly a rupee is');

    const held = await shop.placeOrder({ totalPaise: 50000 });
    await inTx((tx) => holdOrder(tx, held.id, 'payment_mismatch', { actor: 'user:1' }));
    await assert.rejects(shop.start(held.id), { code: 'conflict', reason: 'in_review' });

    const gone = await shop.placeOrder({ totalPaise: 50000 });
    await inTx((tx) => changeOrder(tx, gone.id, { fulfilment: 'cancelled', cancelReason: 'seller', actor: 'user:1' }));
    await assert.rejects(shop.start(gone.id), { code: 'conflict', reason: 'not_payable' });
    assert.equal((await shop.payments(gone.id)).length, 0, 'no payment row for a refused start');
  });

  await t.test('start makes one gateway order for the exact amount, on the linked account, however many starts arrive', async () => {
    const order = await shop.placeOrder({ totalPaise: 70000 });
    const [a, b] = await Promise.all([shop.start(order.id), shop.start(order.id)]);
    const again = await shop.start(order.id);
    assert.equal(a.gateway.gatewayOrderId, b.gateway.gatewayOrderId);
    assert.equal(again.gateway.gatewayOrderId, a.gateway.gatewayOrderId);
    assert.equal(a.paymentId, again.paymentId);
    const atGateway = (await world.rzp.get('/state')).orders.filter((o) => o.receipt === order.order_number);
    assert.equal(atGateway.length, 1, 'the gateway was asked once');
    assert.equal(atGateway[0].amount, 70000);
    assert.deepEqual(atGateway[0].notes, { account: linked }, 'a managed order names the seller’s linked account');
    const rows = await shop.payments(order.id);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].account_ref, linked);
    assert.equal(rows[0].purpose, 'full');
    assert.equal(Number(rows[0].amount_paise), 70000);
    assert.equal(a.gateway.display.name, 'Lamp House');
    assert.equal((await shop.order(order.id)).gateway_mode, 'managed', 'the account is fixed with the order');

    const advance = await shop.placeOrder({ mode: 'part_advance', totalPaise: 80000, advancePaise: 20000 });
    const placed = await shop.start(advance.id);
    assert.equal(placed.gateway.amountPaise, 20000, 'a part-advance order pays its advance online');
    assert.equal((await shop.payments(advance.id))[0].purpose, 'advance');
  });

  await t.test('the checkout shows the seller’s own logo and colour only when they are safe to show', async () => {
    await shop.inTenant(() => shop.repos.brandKit.save({}));
    const setKit = (logo, colors) => shop.sql('UPDATE brand_kits SET logo_url = $2, colors = $3::jsonb WHERE tenant_id = $1', [shop.tenant.id, logo, JSON.stringify(colors)]);
    const display = async (baseUrl) => {
      const order = await shop.placeOrder({ totalPaise: 30000 });
      return (await shop.run((p) => p.start(order.id, { baseUrl }))).gateway.display;
    };
    await setKit('/media/logo.png', { primary: '#1A2B3C' });
    let shown = await display('https://lamp.example');
    assert.equal(shown.image, 'https://lamp.example/media/logo.png', 'a logo on the store is given with the store’s address');
    assert.equal(shown.color, '#1A2B3C');
    assert.equal((await display('ftp://lamp.example')).image, '', 'never with an address that is not the web');
    await setKit('https://cdn.example/logo.png', { primary: 'red' });
    shown = await display('https://lamp.example');
    assert.equal(shown.image, 'https://cdn.example/logo.png');
    assert.equal(shown.color, '', 'a colour that is not #rrggbb is not passed on');
    await setKit('http://cdn.example/logo.png', { primary: '#1A2B3C00' });
    shown = await display('https://lamp.example');
    assert.equal(shown.image, '', 'an insecure logo is not shown');
    assert.equal(shown.color, '');
    await setKit('logo.png', { primary: 'x#1A2B3C' });
    shown = await display('https://lamp.example');
    assert.equal(shown.image, '');
    assert.equal(shown.color, '');
    await shop.sql('UPDATE brand_kits SET logo_url = $2, colors = $3::jsonb WHERE tenant_id = $1', [shop.tenant.id, '', '{}']);
  });

  await t.test('an event naming no payment of ours, or another gateway order, changes nothing', async () => {
    const { order, paymentId, gatewayOrderId } = await started();
    assert.deepEqual(await apply(99999999, gp(gatewayOrderId)), { outcome: 'unknown_order' });
    assert.deepEqual(await apply(paymentId, gp('order_SomebodyElse1')), { outcome: 'unknown_order' });
    assert.deepEqual(await apply(paymentId, { ...gp(gatewayOrderId), id: 'not a gateway id' }), { outcome: 'unknown_order' });
    assert.deepEqual(await apply(paymentId, gp(gatewayOrderId, { status: 'refunded' })), { outcome: 'not_handled' });
    assert.equal((await shop.order(order.id)).payment_status, 'unpaid');
    assert.equal((await shop.payments(order.id))[0].status, 'created');
  });

  await t.test('authorised and failed attempts: one attempt’s news never overwrites another’s, and a failure keeps its code', async () => {
    const { order, paymentId, gatewayOrderId } = await started();
    const first = gp(gatewayOrderId, { status: 'authorized', method: 'card' });
    assert.equal((await apply(paymentId, first)).outcome, 'processed');
    let [row] = await shop.payments(order.id);
    assert.deepEqual([row.status, row.gateway_payment_id, row.method], ['authorized', first.id, 'card']);

    const other = gp(gatewayOrderId, { status: 'authorized', method: 'upi' });
    assert.equal((await apply(paymentId, other)).outcome, 'stale', 'a second attempt’s authorisation does not take the row');
    assert.equal((await apply(paymentId, { ...other, status: 'failed' })).outcome, 'stale', 'another attempt failing says nothing about this one');
    [row] = await shop.payments(order.id);
    assert.deepEqual([row.status, row.gateway_payment_id], ['authorized', first.id]);

    assert.equal((await apply(paymentId, { ...first, status: 'failed', errorCode: '' })).outcome, 'processed');
    [row] = await shop.payments(order.id);
    assert.deepEqual([row.status, row.error_code], ['failed', 'payment_failed'], 'a failure with no code is still a failure');

    const retry = gp(gatewayOrderId, { status: 'failed', errorCode: 'GATEWAY_ERROR' });
    assert.equal((await apply(paymentId, retry)).outcome, 'stale', 'failed is already failed: no move');
    [row] = await shop.payments(order.id);
    assert.deepEqual([row.status, row.gateway_payment_id, row.error_code], ['failed', retry.id, 'GATEWAY_ERROR'], 'the row shows the latest failed attempt and its code');
    const coded = await started();
    assert.equal((await apply(coded.paymentId, gp(coded.gatewayOrderId, { status: 'failed', errorCode: 'GATEWAY_ERROR', method: 'netbanking' }))).outcome, 'processed');
    const [codedRow] = await shop.payments(coded.order.id);
    assert.deepEqual([codedRow.status, codedRow.error_code, codedRow.method], ['failed', 'GATEWAY_ERROR', 'netbanking'], 'the gateway’s own code is kept');
    assert.equal((await shop.order(order.id)).payment_status, 'unpaid');

    // Captured stays captured: a late failure and a late authorisation change nothing.
    const paid = gp(gatewayOrderId);
    assert.equal((await apply(paymentId, paid)).outcome, 'processed');
    assert.equal((await apply(paymentId, { ...paid, status: 'failed' })).outcome, 'stale');
    assert.equal((await apply(paymentId, { ...paid, status: 'authorized' })).outcome, 'stale');
    [row] = await shop.payments(order.id);
    assert.deepEqual([row.status, row.gateway_payment_id, row.error_code], ['captured', paid.id, '']);
    assert.equal((await shop.order(order.id)).payment_status, 'paid');
  });

  await t.test('a capture is the sale less the fee and its GST, written once; a capture with no fee writes the sale alone', async () => {
    const { order, paymentId, gatewayOrderId } = await started(50000);
    const paid = gp(gatewayOrderId, { feePaise: 1180, taxPaise: 180 });
    const res = await apply(paymentId, paid);
    assert.equal(res.outcome, 'processed');
    assert.equal(res.order.payment_status, 'paid');
    assert.equal(res.order.fulfilment_status, 'new');
    const [row] = await shop.payments(order.id);
    assert.deepEqual([Number(row.fee_paise), Number(row.fee_tax_paise), row.fee_unknown, Number(row.transfer_paise)], [1000, 180, false, 48820]);
    assert.equal(Number((await shop.order(order.id)).paid_paise), 50000);
    assert.equal((await apply(paymentId, paid)).outcome, 'stale', 'the same capture again changes nothing');
    assert.deepEqual((await shop.lines(order.id)).map((l) => [l.kind, Number(l.amount_paise), l.status]), [['sale', 50000, 'ok'], ['gateway_fee', -1000, 'ok'], ['gateway_fee_tax', -180, 'ok']]);

    const bare = await started(40000);
    await apply(bare.paymentId, gp(bare.gatewayOrderId, { amountPaise: 40000, feePaise: null, taxPaise: null }));
    const [held] = await shop.payments(bare.order.id);
    assert.deepEqual([held.fee_unknown, Number(held.fee_paise), Number(held.transfer_paise)], [true, 0, 0], 'no fee: nothing is due to the seller yet');
    assert.deepEqual((await shop.lines(bare.order.id)).map((l) => [l.kind, Number(l.amount_paise)]), [['sale', 40000]], 'no fee line of 0');

    // A later event for the same payment that reports the fee fills it in; one for another payment does not.
    assert.equal((await shop.run((p) => p.applyFee(99999999, {}))), null);
    const other = await shop.run((p) => p.applyFee(held.id, { id: gid('pay'), feePaise: 944, taxPaise: 144 }));
    assert.equal(other.fee_unknown, true, 'a fee for another gateway payment is not this one’s');
    const learnt = await apply(held.id, { ...gp(bare.gatewayOrderId), id: held.gateway_payment_id, amountPaise: 40000, feePaise: 944, taxPaise: 144 });
    assert.equal(learnt.outcome, 'processed');
    const [known] = await shop.payments(bare.order.id);
    assert.deepEqual([known.fee_unknown, Number(known.fee_paise), Number(known.fee_tax_paise), Number(known.transfer_paise)], [false, 800, 144, 39056]);
    assert.deepEqual((await shop.lines(bare.order.id)).map((l) => [l.kind, Number(l.amount_paise)]), [['sale', 40000], ['gateway_fee', -800], ['gateway_fee_tax', -144]]);
    const again = await shop.run((p) => p.applyFee(held.id, { id: held.gateway_payment_id, feePaise: 2000, taxPaise: 0 }));
    assert.equal(Number(again.fee_paise), 800, 'a fee already known is not changed');
  });

  await t.test('a capture that does not match the order holds it unpaid, tells the owner and ops once, and records what came', async () => {
    const { order, paymentId, gatewayOrderId } = await started(50000);
    const wrong = gp(gatewayOrderId, { currency: 'USD' });
    assert.deepEqual(await apply(paymentId, wrong), { outcome: 'amount_mismatch' });
    assert.deepEqual(await apply(paymentId, wrong), { outcome: 'amount_mismatch' }, 'told again, the same answer');
    const now = await shop.order(order.id);
    assert.deepEqual([now.payment_status, now.hold_reason], ['unpaid', 'payment_mismatch']);
    const [row] = await shop.payments(order.id);
    assert.deepEqual([row.status, row.needs_review, row.error_code, row.gateway_payment_id], ['created', true, 'amount_mismatch', wrong.id]);
    const alerts = await alertsFor('payment.mismatch', order.id);
    assert.deepEqual(alerts.map((a) => a.audience).sort(), ['ops', 'owner']);
    assert.match(alerts[0].message, /₹500 was due/);
    const [gap] = await gapsFor(`payment:${paymentId}`);
    assert.deepEqual([gap.kind, gap.details.expectedPaise, gap.details.gotPaise, gap.details.currencyOk], ['amount_mismatch', 50000, 50000, false]);
    assert.equal((await shop.lines(order.id)).length, 0, 'nothing on the statement');

    const short = await started(50000);
    await apply(short.paymentId, gp(short.gatewayOrderId, { amountPaise: 49999 }));
    const [shortGap] = await gapsFor(`payment:${short.paymentId}`);
    assert.deepEqual([shortGap.details.gotPaise, shortGap.details.currencyOk], [49999, true]);
    const none = await started(50000);
    await apply(none.paymentId, gp(none.gatewayOrderId, { amountPaise: -1 }));
    assert.equal((await gapsFor(`payment:${none.paymentId}`))[0].details.gotPaise, 0, 'no amount is recorded as 0');
  });

  await t.test('money taken twice: a keepable extra is its own held row, owner and ops told; one that is not is a gap for ops', async () => {
    const { order, paymentId, gatewayOrderId } = await started(50000);
    await apply(paymentId, gp(gatewayOrderId));
    const extra = gp(gatewayOrderId, { feePaise: null, taxPaise: null });
    assert.deepEqual(await apply(paymentId, extra), { outcome: 'duplicate_capture' });
    assert.deepEqual(await apply(paymentId, extra), { outcome: 'duplicate_capture' }, 'the same extra told again');
    const rows = await shop.payments(order.id);
    assert.equal(rows.length, 2, 'one row for the extra, however often it is told');
    const dup = rows[1];
    assert.deepEqual([dup.purpose, dup.status, Number(dup.amount_paise), dup.gateway_payment_id, dup.needs_review, dup.fee_unknown], ['duplicate', 'captured', 50000, extra.id, true, true]);
    assert.equal(Number((await shop.order(order.id)).paid_paise), 50000, 'the extra is never counted as paid');
    assert.deepEqual((await shop.lines(order.id)).map((l) => l.kind), ['sale', 'gateway_fee', 'gateway_fee_tax'], 'and never a sale');
    const alerts = await alertsFor('payment.duplicate_capture', order.id);
    assert.deepEqual(alerts.map((a) => a.audience).sort(), ['ops', 'owner']);
    assert.match(alerts[0].message, /paid twice at the gateway: ₹500 too much/);
    const [gap] = await gapsFor(`payment:${dup.id}`);
    assert.deepEqual([gap.details.reason, gap.details.gatewayPaymentId, gap.details.salePaymentId, gap.details.amountPaise, gap.details.currencyOk], ['duplicate_capture', extra.id, paymentId, 50000, true]);

    const foreign = gp(gatewayOrderId, { currency: 'USD' });
    assert.deepEqual(await apply(paymentId, foreign), { outcome: 'duplicate_capture' });
    assert.equal((await shop.payments(order.id)).length, 2, 'money in another currency cannot be refunded from the order: no row');
    const told = (await alertsFor('payment.duplicate_capture', order.id)).filter((a) => a.dedupe_key === `payment-dup:gw-${foreign.id}`);
    assert.deepEqual(told.map((a) => a.audience), ['ops'], 'only ops are told about one that cannot be refunded from the order');
    assert.match(told[0].message, /can't be refunded from the order/);
    const [foreignGap] = await gapsFor(`payment:gw-${foreign.id}`);
    assert.deepEqual([foreignGap.details.amountPaise, foreignGap.details.currencyOk], [50000, false]);

    const nothing = gp(gatewayOrderId, { amountPaise: 0 });
    await apply(paymentId, nothing);
    assert.equal((await shop.payments(order.id)).length, 2, 'nothing taken: no row');
    assert.equal((await gapsFor(`payment:gw-${nothing.id}`))[0].details.amountPaise, 0);
  });

  await t.test('a second attempt of the same order captured after the first is the extra, not a second sale', async () => {
    const { order, paymentId, gatewayOrderId } = await started(50000);
    await apply(paymentId, gp(gatewayOrderId));
    const twinOrder = gid('order');
    const [twin] = await shop.sql(
      `INSERT INTO payments (tenant_id, order_id, purpose, provider, mode, account_ref, amount_paise, gateway_order_id) VALUES ($1, $2, 'full', 'razorpay', 'managed', $3, 50000, $4) RETURNING id`,
      [shop.tenant.id, order.id, linked, twinOrder],
    );
    const second = gp(twinOrder, { amountPaise: 45000 });
    assert.deepEqual(await apply(twin.id, second), { outcome: 'duplicate_capture' });
    const [, moved] = await shop.payments(order.id);
    assert.deepEqual([moved.purpose, moved.status, Number(moved.amount_paise), moved.gateway_payment_id, moved.needs_review, moved.error_code, Number(moved.transfer_paise)], ['duplicate', 'captured', 45000, second.id, true, 'duplicate_capture', 0]);
    assert.equal(Number((await shop.order(order.id)).paid_paise), 50000);
    assert.equal((await shop.lines(order.id)).filter((l) => l.kind === 'sale').length, 1);
    assert.deepEqual((await alertsFor('payment.duplicate_capture', order.id)).map((a) => a.audience).sort(), ['ops', 'owner']);
    assert.equal((await gapsFor(`payment:${twin.id}`))[0].details.salePaymentId, paymentId);
  });

  await t.test('money for an order the seller cancelled is kept, the order held for review, and the owner told to refund it', async () => {
    const { order, paymentId, gatewayOrderId } = await started(50000);
    await inTx((tx) => changeOrder(tx, order.id, { fulfilment: 'cancelled', cancelReason: 'seller', actor: 'user:1' }));
    assert.equal((await apply(paymentId, gp(gatewayOrderId))).outcome, 'processed');
    const now = await shop.order(order.id);
    assert.deepEqual([now.payment_status, now.fulfilment_status, now.hold_reason, Number(now.paid_paise)], ['paid', 'cancelled', 'review', 50000]);
    const [alert] = await alertsFor('payment.after_cancel', order.id);
    assert.match(alert.message, /was paid after it was cancelled\. Refund ₹500 to the shopper/);

    const fine = await started(50000);
    await apply(fine.paymentId, gp(fine.gatewayOrderId));
    assert.equal((await shop.order(fine.order.id)).hold_reason, null, 'a normal capture holds nothing');
    assert.equal((await alertsFor('payment.after_cancel', fine.order.id)).length, 0);
  });

  await t.test('the seller’s transfer is sent from a rupee up, never below, and never for a payment held for review', async () => {
    const transfersOf = async (orderId) => {
      const [row] = await shop.payments(orderId);
      return (await world.rzp.get('/state')).transfers.filter((x) => x.source === row.gateway_payment_id).map((x) => x.amount);
    };
    // 102 paise less a 2 paise fee is exactly a rupee; 101 less 2 is not.
    const rupee = await shop.paidOrder({ totalPaise: 102 });
    assert.deepEqual(await transfersOf(rupee.order.id), [100]);
    const under = await shop.paidOrder({ totalPaise: 101 });
    assert.deepEqual(await transfersOf(under.order.id), []);
    const [small] = await shop.payments(under.order.id);
    assert.equal(small.transfer_id, null);

    // A payment a person is to look at is captured, but nothing is sent until they have.
    const held = await shop.placeOrder({ totalPaise: 30000 });
    const placed = await shop.start(held.id);
    const { payment } = await world.rzp.post('/pay', { orderId: placed.gateway.gatewayOrderId, webhook: false });
    await shop.sql('UPDATE payments SET needs_review = true WHERE tenant_id = $1 AND id = $2', [shop.tenant.id, placed.paymentId]);
    const answer = await apply(placed.paymentId, { id: payment.id, orderId: placed.gateway.gatewayOrderId, status: 'captured', amountPaise: 30000, currency: 'INR', method: 'upi', feePaise: payment.fee, taxPaise: payment.tax });
    assert.equal(answer.outcome, 'processed');
    assert.deepEqual(await transfersOf(held.id), []);
    const kept = await shop.run((p) => p.sendTransfer(placed.paymentId));
    assert.deepEqual([kept.status, kept.transfer_id], ['captured', null]);
    assert.deepEqual(await transfersOf(held.id), [], 'asked again, still nothing');
    assert.equal(await shop.run((p) => p.sendTransfer(99999999)), null, 'no such managed capture');
    // Once a person clears it, the payments check sends the sale less the fee.
    await shop.sql('UPDATE payments SET needs_review = false WHERE tenant_id = $1 AND id = $2', [shop.tenant.id, placed.paymentId]);
    const sent = await shop.run((p) => p.sendTransfer(placed.paymentId));
    assert.deepEqual(await transfersOf(held.id), [30000 - payment.fee]);
    assert.deepEqual([Number(sent.transfer_paise), sent.transfer_status], [30000 - payment.fee, 'created']);
    assert.deepEqual(await transfersOf(held.id), [30000 - payment.fee], 'sent once');
    await shop.run((p) => p.sendTransfer(placed.paymentId));
    assert.deepEqual(await transfersOf(held.id), [30000 - payment.fee], 'asked again after it was made: not sent twice');
  });

  await t.test('what Route says about a transfer moves it forward only; a failure or an unexplained reversal is held and told', async () => {
    const { order } = await shop.paidOrder({ totalPaise: 50000 });
    let [row] = await shop.payments(order.id);
    assert.ok(row.transfer_id);
    const transfer = (extra = {}) => ({ id: row.transfer_id, amountPaise: Number(row.transfer_paise), ...extra });
    const tell = (type, extra, paymentId = row.id) => shop.run((p) => p.applyTransfer({ paymentId, transfer: transfer(extra), type }));
    assert.deepEqual(await tell('transfer.processed', {}, 99999999), { outcome: 'unknown_order' });
    assert.deepEqual(await tell('transfer.created'), { outcome: 'not_handled' }, 'an event this module does not read');

    assert.deepEqual(await tell('transfer.processed'), { outcome: 'processed' });
    [row] = await shop.payments(order.id);
    assert.equal(row.transfer_status, 'processed');
    assert.deepEqual((await shop.lines(order.id)).filter((l) => l.kind === 'transfer').map((l) => Number(l.amount_paise)), [Number(row.transfer_paise)]);
    assert.deepEqual(await tell('transfer.processed'), { outcome: 'stale' }, 'the same news again');
    assert.deepEqual(await tell('transfer.settled'), { outcome: 'processed' });
    assert.deepEqual(await tell('transfer.processed'), { outcome: 'stale' }, 'never backwards');
    [row] = await shop.payments(order.id);
    assert.deepEqual([row.transfer_status, row.needs_review], ['settled', false]);
    assert.equal((await shop.lines(order.id)).filter((l) => l.kind === 'transfer').length, 1, 'one transfer line');

    // Taken back by Route with no refund to explain it: held for review, the owner and ops told it was taken back.
    assert.deepEqual(await tell('transfer.reversed', { amountReversedPaise: 1000 }), { outcome: 'processed' });
    [row] = await shop.payments(order.id);
    assert.deepEqual([row.transfer_status, Number(row.reversed_paise), row.needs_review], ['reversed', 1000, true]);
    const alerts = await alertsFor('payment.transfer_review', order.id);
    assert.deepEqual(alerts.map((a) => a.audience).sort(), ['ops', 'owner']);
    assert.match(alerts[0].message, /was taken back by the gateway/);
    assert.deepEqual((await shop.lines(order.id)).filter((l) => l.ref === `payment:${row.id}`).map((l) => l.status), ['review', 'review', 'review', 'review']);
    assert.deepEqual(await tell('transfer.reversed', { amountReversedPaise: 1000 }), { outcome: 'stale' }, 'the same total again is no news');
    assert.deepEqual(await tell('transfer.reversed', { amountReversedPaise: 2500 }), { outcome: 'processed' }, 'a larger running total is');
    [row] = await shop.payments(order.id);
    assert.equal(Number(row.reversed_paise), 2500);

    // A failed transfer: held, and its message says it failed.
    const second = await shop.paidOrder({ totalPaise: 40000 });
    const [failing] = await shop.payments(second.order.id);
    assert.deepEqual(await shop.run((p) => p.applyTransfer({ paymentId: failing.id, transfer: { id: failing.transfer_id }, type: 'transfer.failed' })), { outcome: 'processed' });
    const [failed] = await shop.payments(second.order.id);
    assert.deepEqual([failed.transfer_status, failed.needs_review, Number(failed.transfer_paise)], ['failed', true, Number(failing.transfer_paise)]);
    const [told] = await alertsFor('payment.transfer_review', second.order.id);
    assert.match(told.message, /to the seller account failed/);
    assert.equal((await gapsFor(`payment:${failed.id}`))[0].kind, 'transfer_failed');
    assert.deepEqual(await shop.run((p) => p.applyTransfer({ paymentId: failing.id, transfer: { id: failing.transfer_id }, type: 'transfer.failed' })), { outcome: 'stale' });
  });

  await t.test('cash at the door is recorded once for a cash order, never for one paid online; nothing to collect is voided once', async () => {
    const online = await shop.paidOrder({ totalPaise: 30000 });
    assert.deepEqual(await shop.run((p) => p.recordCodCollected(online.order.id)), { recorded: false });
    assert.deepEqual(await shop.run((p) => p.recordCodCollected(99999999)), { recorded: false });
    assert.deepEqual(await shop.run((p) => p.voidCod(online.order.id)), { voided: false });

    const cod = await shop.placeOrder({ mode: 'cod', totalPaise: 45000 });
    assert.deepEqual(await shop.run((p) => p.recordCodCollected(cod.id)), { recorded: false }, 'nothing is due before the order is confirmed');
    await inTx((tx) => changeOrder(tx, cod.id, { payment: 'cod_due', fulfilment: 'new', actor: 'shopper' }));
    const first = await shop.run((p) => p.recordCodCollected(cod.id, { actor: 'user:1' }));
    assert.equal(first.recorded, true);
    assert.deepEqual(await shop.run((p) => p.recordCodCollected(cod.id)), { recorded: false }, 'collected once');
    const rows = await shop.payments(cod.id);
    assert.equal(rows.length, 1);
    assert.deepEqual([Number(rows[0].id), rows[0].purpose, rows[0].status, Number(rows[0].amount_paise), rows[0].method], [first.paymentId, 'cod', 'captured', 45000, 'cod']);
    const now = await shop.order(cod.id);
    assert.deepEqual([now.payment_status, Number(now.paid_paise)], ['paid', 45000]);
    assert.deepEqual((await shop.lines(cod.id)).map((l) => [l.kind, Number(l.amount_paise)]), [['sale', 45000]]);
    assert.deepEqual(await shop.run((p) => p.voidCod(cod.id)), { voided: false }, 'collected money is not voided');

    const returned = await shop.placeOrder({ mode: 'cod', totalPaise: 20000 });
    await inTx((tx) => changeOrder(tx, returned.id, { payment: 'cod_due', fulfilment: 'new', actor: 'shopper' }));
    assert.deepEqual(await shop.run((p) => p.voidCod(returned.id)), { voided: true });
    assert.equal((await shop.order(returned.id)).payment_status, 'voided');
    assert.deepEqual(await shop.run((p) => p.voidCod(returned.id)), { voided: false });
    assert.deepEqual(await shop.run((p) => p.recordCodCollected(returned.id)), { recorded: false }, 'nothing is collected on a voided order');
    assert.equal((await shop.payments(returned.id)).length, 0);

    // Part advance: the advance online, the balance at the door, also after part of the advance was refunded.
    const advance = await shop.paidOrder({ mode: 'part_advance', totalPaise: 60000, advancePaise: 15000 });
    assert.equal(advance.order.payment_status, 'advance_paid');
    await shop.run((p) => p.refunds.create(advance.order.id, { amountPaise: 5000, reason: 'Late', idempotencyKey: `rf-${crypto.randomUUID()}`, actor: 'user:1' }));
    await world.settle();
    assert.equal((await shop.order(advance.order.id)).payment_status, 'partially_refunded');
    const door = await shop.run((p) => p.recordCodCollected(advance.order.id));
    assert.equal(door.recorded, true);
    const cash = (await shop.payments(advance.order.id)).find((r) => r.purpose === 'cod');
    assert.equal(Number(cash.amount_paise), 45000, 'the balance, not the total');
  });
});
