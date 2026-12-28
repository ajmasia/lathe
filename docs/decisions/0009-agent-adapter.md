# 0009. A thin agent adapter from day one

- Status: accepted · 2026-12-14 · amended by ADR 0030 · amended by ADR 0032

## Context
lathe starts with Claude Code but aims to run with other agents. In ai-rig about a quarter of the
code was specific to one agent and spread across the codebase.

## Decision
- An `AgentAdapter` interface exists from the first commit, as thin as possible: installing the
  integration, its hooks, starting a subagent and starting a session (ADR 0007), and what the agent
  can do.
- Only Claude Code implements it. Its integration installs at user level and calls `lth` from the
  `PATH`, with a backup before touching the agent's settings. Nothing goes into a repo.

## Consequences
- Code outside the adapter never names an agent's tools or files.
- A second agent is a new implementation, and a test of the boundary.
