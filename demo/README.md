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

Four runs on 2026-12-29, all of them listed, with the project, the task and the patch as they
are here: Ringi 2.7.1 with the default settings, macOS, Codex CLI 0.179.0 (`gpt-6.1-sol`)
and Claude Code 2.1.355 (`claude-fable-5`).

| Run | Result | Time | Cost |
| --- | --- | --- | --- |
| A, first | `HUMAN_DECISION_REQUIRED`, planted bug found | 1m 13s | 0.63 USD |
| A, second | `HUMAN_DECISION_REQUIRED`, planted bug found | 1m 19s | 0.52 USD |
| A, third | `HUMAN_DECISION_REQUIRED`, planted bug found | 1m 23s | 0.56 USD |
| B | `APPROVE` in round 1 | 2m 2s | at least 0.55 USD |

The costs are the figures of Claude Code, not a bill. The Codex CLI gives no cost, so the
one of scene B covers only the review.

In scene A the reviewer reported the same two problems each time: the planted bug (`HIGH`),
and that no test tells the value before the discount from the value after it (`MEDIUM`). In
scene B the writer used the value after the discount, and the reviewer had no findings.

We planted the bug and chose the example ourselves. Three reviews of one change are an
example, not a measurement of how often Ringi finds a bug.
