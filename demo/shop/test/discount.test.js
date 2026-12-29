import assert from 'node:assert/strict';
import test from 'node:test';
import { discountAmount } from '../src/discount.js';

test('takes the percentage of the code', () => {
  assert.equal(discountAmount(3000, 'WELCOME10'), 300);
  assert.equal(discountAmount(3000, 'SPRING20'), 600);
});

test('rounds to the nearest cent', () => {
  assert.equal(discountAmount(1999, 'WELCOME10'), 200);
});

test('is zero without a code', () => {
  assert.equal(discountAmount(3000), 0);
});

test('rejects an unknown code', () => {
  assert.throws(() => discountAmount(3000, 'NOPE'), /Unknown discount code/);
});
