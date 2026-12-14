# Changelog

All notable changes to this project are documented here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/). Entries are derived from Conventional Commits.

## [Unreleased]

### Added

- `lth` runs from any repo with Node 24 and no build step: `help`, `repo` (the repo's id, from its
  normalised remote or its root commit), `config get|set` (kept outside the repo) and `doctor` (health
  and readiness apart). Every command answers in JSON with exit code 0, 3 or 1.
- CI runs the type check and the tests on every pull request.
- Decision record 0014: `yaml` is the one runtime dependency.
- Decision records 0012 (the judge) and 0013 (the judge and a minimal review enter v0.1).
- README, prior art, the MIT license and the first decision records (0001 to 0011).
