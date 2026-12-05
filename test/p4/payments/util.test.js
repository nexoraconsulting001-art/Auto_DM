// The payments module's small rules, without a database: what a gateway answer is cut down to, which order ids are ever
// looked up, when a fee counts as reported, how amounts and account ids are shown to a seller, and what an API caller is told.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ApiError } from '../../../src/contracts/api/index.js';
import { toGatewayPayment } from '../../../src/modules/payments/service.js';
import { PaymentError, asApiError, feeReported, isGatewayId, lockOrder, maskId, methodOf, paiseOf, rupees } from '../../../src/modules/payments/util.js';
import { withTenant } from '../../../src/tenancy.js';

test('a gateway payment is cut down to ids, amounts and statuses; anything not an id or a whole amount is dropped', () => {
  assert.equal(toGatewayPayment(null), null);
  assert.equal(toGatewayPayment({ status: 'captured', amountPaise: 100 }), null, 'no id: not a payment');
  assert.equal(toGatewayPayment({ id: 'pay 1; drop', status: 'captured' }), null, 'an id that is not a gateway id');

  const gp = toGatewayPayment({ id: 'pay_A1', orderId: 'order_B2', status: 'captured', amountPaise: 99900, currency: 'USD', method: 'card', feePaise: 2358, taxPaise: 360, errorCode: 'BAD-REQUEST error!', card: { number: '4111' }, vpa: 'a@b' });
  assert.deepEqual(gp, { id: 'pay_A1', orderId: 'order_B2', status: 'captured', amountPaise: 99900, currency: 'USD', method: 'card', feePaise: 2358, taxPaise: 360, errorCode: 'BADREQUESTerror' });

  const bare = toGatewayPayment({ id: 'pay_A2', orderId: 'order/../x', amountPaise: -5, currency: 12, method: 'emi', feePaise: 1.5, errorCode: 7 });
  assert.equal(bare.orderId, null, 'an order id that is not a gateway id is no order');
  assert.equal(bare.status, '', 'no status is an empty one, never a made-up one');
  assert.equal(bare.amountPaise, null, 'a negative amount is no amount');
  assert.equal(bare.currency, 'INR', 'a currency that is not a string is read as INR');
  assert.equal(bare.method, 'other');
  assert.equal(bare.feePaise, null, 'a fee that is not whole paise is not reported, never 0');
  assert.equal(bare.taxPaise, null);
  assert.equal(bare.errorCode, '');

  assert.equal(toGatewayPayment({ id: 'pay_A3', errorCode: 'E'.repeat(200) }).errorCode.length, 80, 'an error code is kept to 80 characters');
  assert.equal(toGatewayPayment({ id: 'pay_A4', status: 7 }).status, '7');
});

test('a fee is reported only when the gateway gave one; in managed mode a fee of exactly 0 is not yet reported', () => {
  assert.equal(feeReported(null, 'managed'), false);
  assert.equal(feeReported({ feePaise: null }, 'own'), false);
  assert.equal(feeReported({}, 'own'), false);
  assert.equal(feeReported({ feePaise: 0 }, 'managed'), false);
  assert.equal(feeReported({ feePaise: 0 }, 'own'), true, 'the seller’s own account: 0 is its own figure');
  assert.equal(feeReported({ feePaise: 1 }, 'managed'), true);
  assert.equal(feeReported({ feePaise: 2358 }, 'own'), true);
});

test('only an order id a database row can have is ever looked up, inside the business', async () => {
  const asked = [];
  const t = { query: async (text, params) => { asked.push(params); return [{ id: params[1], tenant_id: params[0] }]; } };
  await withTenant({ id: 7 }, async () => {
    for (const bad of [0, -1, 1.5, 'abc', null, 2147483648, '2147483648']) assert.equal(await lockOrder(t, bad), null, `order id ${bad}`);
    assert.equal(asked.length, 0, 'nothing is asked for an id no order can have');
    assert.deepEqual(await lockOrder(t, 1), { id: 1, tenant_id: 7 });
    assert.deepEqual(await lockOrder(t, '2147483647'), { id: 2147483647, tenant_id: 7 });
  });
  assert.deepEqual(asked, [[7, 1], [7, 2147483647]]);
  const none = { query: async () => [] };
  assert.equal(await withTenant({ id: 7 }, () => lockOrder(none, 5)), null, 'no such order is null');
});

test('a seller reads rupees with Indian grouping and paise only when there are some', () => {
  assert.equal(rupees(123400), '₹1,234');
  assert.equal(rupees(10000000), '₹1,00,000');
  assert.equal(rupees(123450), '₹1,234.50');
  assert.equal(rupees(5), '₹0.05');
  assert.equal(rupees('99900'), '₹999');
});

test('an account id is shown with its prefix and last four characters only', () => {
  assert.equal(maskId('acc_ABCDEFGH1234'), 'acc_...1234');
  assert.equal(maskId('XYZ987654'), '...7654', 'no prefix: just the last four');
  assert.equal(maskId('12ab_WXYZ'), '...WXYZ', 'a prefix is letters then an underscore at the very start');
  assert.equal(maskId(''), '');
  assert.equal(maskId(null), '');
  assert.equal(maskId(undefined), '');
});

test('how it was paid is one of ours, ids are letters, digits and underscores, and paise are whole and not negative', () => {
  for (const m of ['upi', 'card', 'netbanking', 'wallet']) assert.equal(methodOf(m), m);
  assert.equal(methodOf('emi'), 'other');
  assert.equal(methodOf(''), '');
  assert.equal(methodOf(undefined), '');

  assert.equal(isGatewayId('pay_ABC123'), true);
  assert.equal(isGatewayId('A'.repeat(80)), true);
  assert.equal(isGatewayId('A'.repeat(81)), false);
  assert.equal(isGatewayId(''), false);
  assert.equal(isGatewayId('pay-1'), false);
  assert.equal(isGatewayId('pay_1\n'), false);
  assert.equal(isGatewayId(12345), false);

  assert.equal(paiseOf(0), 0);
  assert.equal(paiseOf(1), 1);
  assert.equal(paiseOf(-1), null);
  assert.equal(paiseOf(1.5), null);
  assert.equal(paiseOf('100'), null);
  assert.equal(paiseOf(2 ** 53), null);
});

test('a payment refusal becomes the API error with its code, message and reason; anything else passes through', () => {
  const err = new PaymentError('conflict', 'This order isn’t paid online.', 'not_payable');
  assert.equal(err.name, 'PaymentError');
  assert.ok(err instanceof Error);
  const api = asApiError(err);
  assert.ok(api instanceof ApiError);
  assert.equal(api.code, 'conflict');
  assert.equal(api.status, 409);
  assert.equal(api.message, 'This order isn’t paid online.');
  assert.equal(api.reason, 'not_payable');

  const plain = asApiError(new PaymentError('not_found', 'We couldn’t find that order.'));
  assert.equal(plain.code, 'not_found');
  assert.equal(plain.reason, undefined, 'no reason given: none sent');
  assert.equal(new PaymentError('not_found', 'x').reason, '');

  const other = new Error('boom');
  assert.equal(asApiError(other), other);
});
