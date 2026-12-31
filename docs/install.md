# Install

lathe needs git, Node 24 or later with npm, and Claude Code. It never uses sudo and writes nothing outside your home.

## Install a release

```sh
curl -fsSL https://raw.githubusercontent.com/ajmasia/lathe/main/scripts/install.sh | sh
```

Piped to `sh`, the installer clones the latest release into lathe's place, `~/.local/share/lth/source` (or
`$XDG_DATA_HOME/lth/source` with `XDG_DATA_HOME` set), then installs that clone. `LTH_VERSION=vX.Y.Z` picks another
release (`curl … | LTH_VERSION=v0.2.0 sh`), and `LTH_REPO` another origin, such as a fork. It stops, changing nothing,
when lathe is already installed there (`lth update` moves it) or the folder holds anything else; if the clone or its
installer fails, it removes the clone it made.

Or clone the release yourself and run its installer, which is what the line above does:

```sh
git clone --branch v0.6.0 https://github.com/ajmasia/lathe.git ~/.local/share/lth/source
~/.local/share/lth/source/scripts/install.sh
```

Either way, the installer checks git, Node and npm,
installs the clone's dependencies with `npm ci`, then runs its `lth install`
([ADR 0031](decisions/0031-installing-and-updating-lathe.md)), which:

- copies the clone's last commit to a stable copy, so editing a checkout never changes the lathe that runs;
- adds to Claude Code's user settings, after backing them up, the read hook with its git guard, the session-start
  hook, the compaction hooks and the hooks that say a permission prompt waits, which decide nothing;
- installs the skills at user level;
- puts `lth` in `~/.local/bin`, running that stable copy
  ([ADR 0030](decisions/0030-the-lth-on-the-path-runs-the-stable-copy.md)).

Make sure `~/.local/bin` is on your `PATH`; `lth doctor` says so when it is not.

## Check it

`lth doctor` reports lathe's health on this machine (Node, git, the config directory), the hooks and whether they
run, the `lth` on your `PATH`, and, apart, whether the current repo is ready: its config, its labels and its
`risk.tier2`. It also warns when Claude Code has the ai-rig plugin enabled: its skills cover the same steps as lathe's, so a request
may load the wrong one. `lth version` says which version runs, its commit and folder, and where it was installed from.

## Update

`lth update` moves the installer's clone to the latest release, or `--to <vX.Y.Z>` (down included), and installs
it. It shows you the move first, with the changelog in between, and makes it only with your OK. Read the changelog:
lathe changes between versions.

## Uninstall

`lth uninstall` removes the hooks, leaving Claude Code's settings as they were, the skills you did not change, the
`lth` in `~/.local/bin` and the stable copies. It removes the installer's clone too, when the installer made it and it
holds no work of your own. Your
config and the tasks' state stay where they are, under your own directories.

## Work from a checkout

To work on lathe itself, use a checkout: `npm ci`, then `node bin/lth.js install`, and again after each `git pull`.
The `lth` it puts on your `PATH` runs the copy of the checkout's last commit, not the checkout itself
([Development](development.md)).
