import assert from 'node:assert/strict';
import test from 'node:test';
import { cartSubtotal } from '../src/cart.js';

test('adds up price times quantity', () => {
  const items = [
    { name: 'Mug', unitPrice: 1250, quantity: 2 },
    { name: 'Notebook', unitPrice: 699, quantity: 1 },
  ];
  assert.equal(cartSubtotal(items), 3199);
});

test('an empty cart costs nothing', () => {
  assert.equal(cartSubtotal([]), 0);
});
