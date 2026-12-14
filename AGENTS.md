# lathe

A personal harness for coding agents, run as `lth`. Status: design; see [README.md](README.md).

## Before changing anything

- Read [docs/decisions](docs/decisions/README.md): a change that contradicts an accepted decision
  needs a new decision record first.
- Read [docs/prior-art.md](docs/prior-art.md) for where the ideas come from.

## Conventions

- Everything in the repo is English; only the conversation with the user follows their language
  (ADR 0011). Issues and pull requests are written as if the repo were public.
- TypeScript run by Node 24 or later, no build step; a new runtime dependency needs an ADR (ADR 0008).
- Git (ADR 0011): one branch per issue `<type>/<issue>-<slug>`, Conventional Commits with the
  component as scope and no attribution trailers, a GitHub pull request with `Closes #N`; CI runs on
  the pull request and the user merges. Never push to `main`. Update `CHANGELOG.md` under
  `Unreleased` in the same change.
- `lth` writes nothing in the repos it works on (ADR 0002).
- Only `src/agent/<agent>.ts` names an agent's tools, files or formats (ADR 0009); a test checks it.

## Tracker

GitHub issues at https://github.com/ajmasia/lathe/issues. Labels: `type/*`, `status/*`, `area/*`
(the components); milestones by version.

## Commands

- Install: `npm ci`.
- Test: `npm test` (runs `node --test` on `test/*.test.ts`; `test/fixtures/` holds stand-ins, not tests); one file: `node --test test/<file>.test.ts`.
- Type check: `npm run typecheck`.
- Lint and format check: `npm run lint`; fix both: `npm run format` (ADR 0015). Code goes in logical blocks
  separated by blank lines; the lint enforces it.
- CLI: `node bin/lth.js <command>` (`lth help` lists them); `bin/lth.js` checks the Node version, then loads `src/cli.ts`.
