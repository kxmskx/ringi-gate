# Free shipping for larger orders

## Goal

Larger orders get free standard shipping, so that customers have a reason to add one
more item.

## Scope

- Standard shipping costs 0 when the order value after the discount is 5000 cents or
  more. Below that it costs the same as today.
- Express shipping always keeps its price.
- `orderSummary` returns the new shipping cost and a total that includes it.

## Acceptance criteria

- An order of exactly 5000 cents has free standard shipping, and one of 4999 cents
  does not.
- An order with express shipping pays for it, whatever its value.
- The new behavior has tests, and the existing tests still pass.

## Required checks

- `npm run lint`
- `npm run test`
- `git diff --check`

## Constraints

- No new dependencies.
- The prices of the shipping methods and the discount codes do not change.

## Deferred items

- Showing the customer how much is missing to free shipping.
- Different thresholds for different countries.
