const PERCENT_BY_CODE = new Map([
  ['WELCOME10', 10],
  ['SPRING20', 20],
]);

export function discountAmount(subtotal, code) {
  if (code === undefined) return 0;
  const percent = PERCENT_BY_CODE.get(code);
  if (percent === undefined) throw new Error(`Unknown discount code: ${code}`);
  return Math.round((subtotal * percent) / 100);
}
