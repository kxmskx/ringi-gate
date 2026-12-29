import assert from 'node:assert/strict';
import test from 'node:test';
import { orderSummary } from '../src/order.js';

const mugs = (quantity) => [{ name: 'Mug', unitPrice: 1250, quantity }];

test('adds standard shipping by default', () => {
  assert.deepEqual(orderSummary({ items: mugs(2) }), {
    subtotal: 2500,
    discount: 0,
    shipping: 499,
    total: 2999,
  });
});

test('takes the discount off the total', () => {
  assert.deepEqual(orderSummary({ items: mugs(2), discountCode: 'WELCOME10' }), {
    subtotal: 2500,
    discount: 250,
    shipping: 499,
    total: 2749,
  });
});

test('adds express shipping when it is chosen', () => {
  assert.equal(orderSummary({ items: mugs(1), shippingMethod: 'express' }).total, 2749);
});
