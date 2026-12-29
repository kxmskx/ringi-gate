# Rules for agents

- Every amount is an integer in cents. Percentages are rounded to the nearest cent.
- Use plain JavaScript modules and add no dependencies.
- Keep each rule in its own module: cart, discount and shipping. `src/order.js` puts
  them together.
- A change of behavior comes with tests in `test/`.
- Run `npm run lint` and `npm run test` after every change.
