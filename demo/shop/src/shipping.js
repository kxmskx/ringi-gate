const PRICE_BY_METHOD = new Map([
  ['standard', 499],
  ['express', 1499],
]);

export function shippingCost(method) {
  const price = PRICE_BY_METHOD.get(method);
  if (price === undefined) throw new Error(`Unknown shipping method: ${method}`);
  return price;
}
