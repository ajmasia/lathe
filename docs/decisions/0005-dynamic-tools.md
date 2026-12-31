# 0005. Dynamic tools: declarative and executable, one contract

- Status: accepted · 2026-12-14 · the settings folder amended by ADR 0044

## Context
A project often needs a tool lathe does not know: another tracker, an error service, an internal
API. Editing lathe for each one does not scale, and an MCP server is not an option for writes
(ADR 0004).

## Decision
- **Level 1, declarative**: `~/.config/lth/tools/<tool>/tool.yaml` gives the base URL, how to
  authenticate (a token in a file with mode 600 or in the system keyring), the allowed hosts, the
  allowed operations (method, path, whether it reads, which fields come back) and a test. A generic
  HTTP engine runs it: `lth tools call <tool> <operation>`. It can be generated from an OpenAPI
  document by picking operations.
- **Level 2, executable**: `lth-tool-<name>`, in any language, reads JSON on stdin and writes JSON
  on stdout under a fixed contract. A new tracker (Jira, Linear) implements the tracker contract.
  lathe passes the credential only to that process.
- Tools live outside any repo, in the user's config, which the user writes or reviews. Each project
  declares which ones it uses. They need no approval step: each runs only against its allowed hosts,
  and every write goes through the scanner (ADR 0003).
- `lth tools test` proves a tool works and, for a read-only one, that writing fails.
- **One contract from day one**: GitHub and ClickUp, lathe's own adapters, implement the tracker and
  forge contract in-process. A conformance suite runs against them and against a test executable
  speaking JSON over stdin and stdout, so an external adapter is proven to work without running the
  built-ins as processes.
- A `connect` skill (like rsc's `connect-tool`) later researches a new tool, proposes the least
  dangerous way and writes the definition for the user to review.

## Consequences
- v0.1: the tracker and forge contract with GitHub on it, the conformance suite and `lth tools test`.
  ClickUp follows after the handover (ADR 0010).
- Later: the level 1 engine and the `connect` skill.
