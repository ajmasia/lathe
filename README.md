<p align="center">
  <img src="docs/assets/logo-light.svg#gh-light-mode-only" alt="lathe" width="120" height="120">
  <img src="docs/assets/logo-dark.svg#gh-dark-mode-only" alt="lathe" width="120" height="120">
</p>

<h1 align="center">lathe</h1>

<p align="center">
  <a href="https://github.com/ajmasia/lathe/actions/workflows/ci.yml"><img src="https://github.com/ajmasia/lathe/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://github.com/ajmasia/lathe/tags"><img src="https://img.shields.io/github/v/tag/ajmasia/lathe?label=version&amp;sort=semver&amp;color=8839EF" alt="Version"></a>
  <a href="package.json"><img src="https://img.shields.io/badge/node-%E2%89%A524-339933?logo=node.js&amp;logoColor=white" alt="Node 24 or later"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="License: MIT"></a>
  <a href="CHANGELOG.md"><img src="https://img.shields.io/badge/changelog-Keep%20a%20Changelog-8839ef" alt="Changelog"></a>
</p>

> **Still changing.** lathe changes between versions as it is used in real work. Read the
> [CHANGELOG](CHANGELOG.md) before you run `lth update`.

A personal harness for coding agents, run as `lth`. You agree with the agent on what to build; it builds it tests
first, reviews it and opens the pull request, every publication through your preview; you merge. lathe leaves
nothing in the repos it works on but what a project chooses to keep in its own (its wiki, its shared settings, its agent instructions), checks everything it sends out, and publishes no text you have not seen first.
Claude Code first; built to be portable to other agents.

## Install

Requires git, Node 24 or later and Claude Code.

```sh
curl -fsSL https://raw.githubusercontent.com/ajmasia/lathe/main/scripts/install.sh | sh
```

Or from a clone of a release:

```sh
git clone --branch v0.6.0 https://github.com/ajmasia/lathe.git ~/.local/share/lth/source
~/.local/share/lth/source/scripts/install.sh
```

It installs lathe's hooks and skills into Claude Code and puts `lth` in `~/.local/bin`. `lth doctor` says what is
missing, `lth update` moves to the latest release, and [Install](docs/install.md) has the rest.

## Documentation

- [Getting started](docs/guide.md): set a repo up, take an issue to a merged pull request, and run tasks in parallel.
- [All the docs](docs/README.md): install, configuration, security, development and how lathe is organised.
- [Decisions](docs/decisions/README.md): why it works the way it does.

## Inspiration

- [rsc-harness](https://github.com/ericrisco/rsc-harness): the way of working lathe follows, where you talk to the agent
  as usual and the skills work underneath, and much of its review.
- ai-rig, lathe's predecessor by the same author, now a private archive: lathe rebuilds it with a smaller scope and
  stricter rules on what stays out of a repo.

## License

[MIT](LICENSE)
