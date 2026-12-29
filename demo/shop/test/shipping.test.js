import assert from 'node:assert/strict';
import test from 'node:test';
import { shippingCost } from '../src/shipping.js';

test('has a price for each method', () => {
  assert.equal(shippingCost('standard'), 499);
  assert.equal(shippingCost('express'), 1499);
});

test('rejects an unknown method', () => {
  assert.throws(() => shippingCost('pigeon'), /Unknown shipping method/);
});
