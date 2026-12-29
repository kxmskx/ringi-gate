import { cartSubtotal } from './cart.js';
import { discountAmount } from './discount.js';
import { shippingCost } from './shipping.js';

export function orderSummary({ items, discountCode, shippingMethod = 'standard' }) {
  const subtotal = cartSubtotal(items);
  const discount = discountAmount(subtotal, discountCode);
  const shipping = shippingCost(shippingMethod);
  return { subtotal, discount, shipping, total: subtotal - discount + shipping };
}
