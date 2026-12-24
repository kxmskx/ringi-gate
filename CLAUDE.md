@AGENTS.md

- When the hooks of [Ringi](docs/agent-hosts.md) are set up in this checkout,
  accept a subagent's change only after a message that starts with
  `Ringi: APPROVE` and names that subagent, or after its own numbered entry
  that starts with `APPROVE` in a message about several subagents. No message,
  `NEEDS YOU` and `NO VERDICT` are not approval: show them to the user.
