# 0014. `yaml` is the one runtime dependency

- Status: accepted · 2026-12-14

## Context
lathe keeps per-repo config as YAML files outside the repo (ADR 0002), which people read and edit by
hand. Node has no YAML parser, and writing one is a source of the input bugs ai-rig spent tests on
(numbers that should stay text, prototype keys). ADR 0008 asks for an ADR per runtime dependency.

## Decision
- `yaml` (pinned to an exact version) is lathe's one runtime dependency, as it was ai-rig's.
- Development needs `typescript` and `@types/node` for the type check; they never ship as runtime
  dependencies.
- Versions are pinned exactly in `package.json` and locked in `package-lock.json`.

## Consequences
- Installing lathe runs `npm ci` once.
- A second runtime dependency needs its own ADR.
