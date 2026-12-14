# 0004. Writes to external systems go through the CLI's API calls

- Status: accepted · 2026-12-14

## Context
lathe reaches trackers, forges and other tools in two possible ways: their API, called by `lth`, or
an MCP server called by the agent. An MCP server that writes is an outbound channel that skips the
scanner and the preview (ADR 0003), its guarantees are the server's, and its answers cost context
nobody controls. ai-rig reached the same rule for its lifecycle; rsc picks "the least dangerous way",
with the official MCP server in read-only mode first.

## Decision
- **Anything that writes or changes state** (create, comment, change status, close, label, open a
  pull request) goes through the API, from `lth`, never through MCP. The CLI is deterministic and
  tested, decides which operations exist, and decides how much text comes back to the agent.
- **MCP only reads or explores**, in read-only mode, and only when there is no API. It is declared
  as one more connection (ADR 0005), with a test proving it cannot write.
- When an API lacks something, the adapter grows; lathe never falls back to MCP.
- On GitHub `lth` uses `gh` and its existing login. Every pull request and comment `lth` publishes
  goes through the scanner and the preview.
- This is a design rule for lathe, not a lock on the user's connectors. `lth doctor` lists active
  connectors that can write, as information.

## Consequences
- A skill that needs a tracker or forge action and finds no command opens a lathe issue instead of
  calling a connector.
- The agent can still run `gh` itself; that is accepted under the accident threat model (ADR 0003).
