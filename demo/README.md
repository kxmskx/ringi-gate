# Demo: a small shop

A tiny shop in Node.js to try Ringi on: a cart, a discount and shipping, without
dependencies. Everything in it is invented. The task is
[free shipping for larger orders](shop/tasks/free-shipping.md).

- `shop/` is the project. Copy it out of this repository before you use it.
- `free-shipping.patch` is a finished change for the task, for scene A. **We planted one
  bug in it on purpose:** the task says that the order value *after* the discount counts,
  but the patch compares the value *before* it. Lint and tests pass anyway.

Both scenes call models and cost money or quota. A model can give a different result each
time, so yours may differ from ours.

## Prepare

You need what the [main README](../README.md#start) lists, and `ringi` installed. Run
this in an empty directory outside any repository:

```sh
git clone https://github.com/kxmskx/ringi-gate.git
cp -R ringi-gate/demo/shop small-shop
cd small-shop
git init -b shop-work      # Ringi does not run on main or master
git add .
git commit -m "Small shop"
ringi doctor
```

Do not copy this file or the patch into `small-shop`: the reviewer reads that directory,
and they give the bug away.

`ringi doctor` should end with `0 fail`. Scene A does not need the writer, so there the
checks `implementer-cli` and `implementer-sandbox` may fail.

## Scene A: review a finished change

```sh
git apply ../ringi-gate/demo/free-shipping.patch
npm run lint
npm run test
ringi run tasks/free-shipping.md --review-only --dry-run   # the plan, no model
ringi run tasks/free-shipping.md --review-only             # calls the reviewer
```

Lint and tests are green. The question is whether the reviewer sees the bug. If it reports
any finding, the run stops with `HUMAN_DECISION_REQUIRED`; without one it ends with
`APPROVE`.

## Scene B: the whole way

Here the writer gets the same task and starts without the patch. Undo it first:

```sh
git restore .
ringi run tasks/free-shipping.md --dry-run   # the plan, no model
ringi run tasks/free-shipping.md             # calls the writer and the reviewer
```

There is no planted bug in this scene. The change stays uncommitted in your working tree.

## Our results

<!-- RESULTS-PLACEHOLDER -->
RESULTS-PLACEHOLDER
