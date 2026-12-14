# 0008. TypeScript on Node, without a build step

- Status: accepted · 2026-12-14

## Context
lathe ports code and, above all, tests from ai-rig, which is TypeScript run directly by Node. Its
contracts (tracker, forge, tools, agent) need checking at the boundaries. A single binary (Go, Rust)
would start faster but means rewriting everything.

## Decision
- TypeScript run directly by Node through type stripping (Node 24 or later), with no build step.
- Type checking runs in CI and before commits; the types protect the contracts.
- As few runtime dependencies as possible; each new one needs an ADR.
- If a hook ever needs more speed, that hook alone is rewritten apart.

## Consequences
- Installing lathe needs a recent Node.
- ai-rig's tests port almost as they are, as lathe's specification.
