# 0031. Installing and updating lathe

- Status: accepted · 2026-12-28 · amends what docs/prior-art.md left out of ai-rig · the piped install added by #296

## Context
lathe ran only from a checkout: there was no way to install a version of it, to know which one runs, or to move to
the next one with what changed (#219). `docs/prior-art.md` left most of ai-rig's install and update machinery out,
and rsc's silent updates. lathe's repo is private, so a script piped from a public URL cannot fetch it; #296 added that path for when it is public.

## Decision
- **The installer runs from a clone.** `scripts/install.sh`, in a clone of a release in `~/.local/share/lth/source`
  made with the user's own git access, checks for git, Node 24 or later and npm, runs `npm ci` and then the clone's own
  `lth install` (ADR 0030): the stable copy, the hook, the skills and the launcher. It never uses `sudo` and writes
  nothing outside `$HOME`.
- **Piped to `sh`, it makes that clone first** (#296):
  `curl -fsSL https://raw.githubusercontent.com/ajmasia/lathe/main/scripts/install.sh | sh` clones the latest release
  (the rule below, read with `git ls-remote`; `LTH_VERSION` picks another, `LTH_REPO` another origin) into lathe's
  place and runs that clone's own installer. It stops, changing nothing, when the place holds a clone (`lth update`
  moves it) or anything else, and removes only the clone it made when a step fails. The raw URL serves the script only
  while the repo is public; with it private, the clone is made by hand as above.
- **Versions are `vX.Y.Z` tags**, cut with `npm run changelog -- <version>` (ADR 0022). The latest is the highest
  one; with none yet, `main`, and `lth update` says so.
- **`lth version`** names the version, the commit that runs, its folder and the checkout or clone it came from.
- **`lth update` never updates by itself.** Its first call previews the move (from, to, up or down, and the
  changelog sections in between) and answers exit 3; only the preview's approved hash, bound to the clone and both
  commits, checks the new version out and installs it with the clone's own code. `--to` picks a release, a lower
  one included.
- **It moves only the installer's clone.** It refuses a clone with local changes or on neither a release nor `main`,
  and a lathe installed from a development checkout, which is updated there with `git pull` and
  `node bin/lth.js install`.
- **`lth uninstall` removes the clone only when the installer installed from it**, as `lth install` records; a
  checkout of the user's is never removed.

## Consequences
- No new dependency and no network but `git fetch` from the clone's own origin.
- Developing lathe goes on from its checkout as before; `lth update` there names what to run instead.
- Releasing (the changelog and the tag) stays a step of its own, outside these commands.
