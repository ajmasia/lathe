# Development

lathe builds itself: each change goes through its own skills, from the grill to a pull request the owner merges.
[AGENTS.md](../AGENTS.md) holds the conventions every change follows. Read the [decisions](decisions/README.md)
before changing anything: a change that contradicts an accepted decision needs a new record first.

## Set up a checkout

```sh
git clone https://github.com/ajmasia/lathe.git
cd lathe
npm ci
node bin/lth.js install
```

`node bin/lth.js` runs the checkout; the `lth` that `install` puts in `~/.local/bin` runs a stable copy of the
checkout's last commit, so run `node bin/lth.js install` again after each `git pull` to try what changed
([ADR 0030](decisions/0030-the-lth-on-the-path-runs-the-stable-copy.md)).

On each machine, from the main checkout, mark lathe's sensitive paths so they get the security lens:

```sh
lth config set risk.tier2 "src/**, skills/**, bin/**, hooks/**, scripts/**, AGENTS.md, CLAUDE.md, .github/**, package.json, package-lock.json, *.config.*, tsconfig.json"
```

## Commands

- `npm test`: the suite (`node --test` on `test/*.test.ts`); one file with `node --test test/<file>.test.ts`.
- `npm run typecheck`: TypeScript, with no build step.
- `npm run lint`: lint and format check; `npm run format` fixes both.

What deserves a test, and at which level, is in [Testing](testing.md).

## Conventions

- TypeScript run by Node 24 or later, no build step; a new runtime dependency needs a decision record.
- One branch per issue, `<type>/<issue>-<slug>`, Conventional Commits with the component as scope, and a pull
  request with `Closes #N`. Never push to `main`.
- Only `src/agent/claude*.ts` names the agent's tools, files and formats; a test checks it.
- No file over 800 lines; the lint fails on one that is.
- Everything in the repo is in English.

## The CI

One workflow, `.github/workflows/ci.yml`, with one job, `test`, the check branch protection requires. It runs on each
pull request, on its merge with the base; a push to `main` does not run it again. Once a day it runs on `main`, to
catch what two merges break together. Start that run by hand, for example before a release, with
`gh workflow run ci.yml`.

`lth pr checks` calls a failure `red-on-base` only when `main`'s last commit has a run of its own. If a pull request
fails in something it did not touch, start one on `main` and compare.

## The changelog

Each change writes its entry as `changes/<issue>.md`: its first line is its section (`Added`, `Changed`, `Fixed`,
`Removed` or `Security`), the rest its entries. A change that adds one thing and fixes another writes both in the same
fragment: a later line of a section's name alone starts the next section. Never edit `CHANGELOG.md` in a change: only a release does, and CI
fails a pull request that touches it off a `release/*` branch
([ADR 0022](decisions/0022-changelog-fragments.md)).

## Cutting a release

1. From an up-to-date `main`, make a branch `release/<version>`.
2. `npm run changelog -- <version>` gathers every fragment into `CHANGELOG.md` under that version and removes them.
3. Set the version in `package.json` and its lock (`npm version <version> --no-git-tag-version`), and the release
   the README, the install page and the project page (`docs/index.html`) name.
4. Open a pull request from that branch. Once it is merged, tag the merge commit `v<version>` and push the tag:
   `lth update` and the installer find releases by their tags.
5. Publish the GitHub Release of that tag, marked the latest, with the version's section of `CHANGELOG.md` as its
   notes. `npm run release-notes -- <version>` prints that section, and fails on a version the changelog does not
   have, so nothing is published then:

   ```sh
   notes=$(npm run --silent release-notes -- <version>) &&
     gh release create v<version> --verify-tag --latest --title v<version> --notes "$notes"
   ```
