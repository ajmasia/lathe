# 0015. Lint and format with enforced spacing

- Status: accepted · 2026-12-14

## Context
Code packed line after line is hard to read. lathe's code is laid out in logical blocks separated by
blank lines: declarations, then what uses them, then the next step; a blank line around every block
and every `if`, after the shebang and the imports, before `return`. Left to taste, that layout drifts.
A formatter alone does not keep it: formatters keep blank lines but never add them.

## Decision
- **Prettier** formats and wraps long lines: double quotes, semicolons, two-space indent, lines up to
  140 characters, trailing commas.
- **ESLint** with `typescript-eslint` (recommended rules) and `@stylistic` lints and enforces the
  spacing with `padding-line-between-statements`; a small local rule adds the blank line after the
  shebang. `eslint --fix` inserts the blank lines Prettier then keeps.
- `npm run lint` checks both; `npm run format` fixes both. CI runs the lint on every pull request.
- They run on lathe's own code only (`bin`, `src`, `test`, CI and config files); Markdown keeps its
  hand-wrapped layout.
- **TypeScript is pinned to 6.0**, the last JavaScript release, for the type check too:
  `typescript-eslint` does not support the native TypeScript 7 yet. Moving to 7 waits for it.
- All are development dependencies; `yaml` stays the one runtime dependency (ADR 0014).

## Consequences
- A change that leaves code packed fails CI; `npm run format` fixes it.
- Agents write code in blocks from the start, and the lint catches what they miss.
