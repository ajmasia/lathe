#!/bin/sh
# lathe's installer (#219, #296, ADR 0031). Piped to sh, it clones a release of lathe into its place and installs it:
#
#   curl -fsSL https://raw.githubusercontent.com/ajmasia/lathe/main/scripts/install.sh | sh
#
# LTH_VERSION=vX.Y.Z picks the release (the latest by default, or main when there is none yet), LTH_REPO another
# origin. Run from a clone of lathe, it installs that clone:
#
#   git clone --branch <release> <lathe's git URL> ~/.local/share/lth/source
#   ~/.local/share/lth/source/scripts/install.sh
#
# Either way the place is ~/.local/share/lth/source, or $XDG_DATA_HOME/lth/source with XDG_DATA_HOME set.
#
# It checks for git, Node 24 or later and npm, installs the clone's dependencies with npm ci, then runs the clone's
# own `lth install`: the stable copy, the read hook, the skills and `lth` in ~/.local/bin. It never uses sudo and
# writes nothing outside $HOME. Everything runs from main(), called on the last line, so a script cut halfway runs
# nothing.

set -eu
unset CDPATH

say() { printf 'lth: %s\n' "$*"; }
fail() { printf 'lth: %s\n' "$*" >&2; exit 1; }

need_tools() {
  command -v git >/dev/null 2>&1 || fail "git is required"
  command -v node >/dev/null 2>&1 || fail "Node 24 or later is required (node not found)"
  command -v npm >/dev/null 2>&1 || fail "npm is required (it comes with Node)"
  major=$(node -p 'process.versions.node.split(".")[0]')
  [ "$major" -ge 24 ] || fail "Node 24 or later is required (found $(node --version))"
}

# The highest vX.Y.Z of the tags `git ls-remote` gave (the rule lth update uses), without its v; empty with none.
latest() {
  printf '%s\n' "$1" | sed -n 's#^.*refs/tags/v\([0-9][0-9]*\.[0-9][0-9]*\.[0-9][0-9]*\)$#\1#p' |
    sort -t. -k1,1n -k2,2n -k3,3n | tail -n 1
}

# Piped to sh: clone the release into lathe's place, then run that clone's own installer.
from_pipe() {
  repo="${LTH_REPO:-https://github.com/ajmasia/lathe.git}"
  existed=""

  if [ -e "$place" ] || [ -L "$place" ]; then
    [ -f "$place/bin/lth.js" ] &&
      fail "lathe is already in $place: run lth update (or lth update --to <vX.Y.Z>); if lth never got installed from it, run $place/scripts/install.sh, or remove the folder and run this line again"
    { [ -d "$place" ] && [ ! -L "$place" ] && [ -z "$(ls -A "$place")" ]; } ||
      fail "$place is not empty: move what is there, or install from a clone of your own (docs/install.md)"
    existed=1
  fi

  tags=$(git ls-remote --tags --refs "$repo") || fail "cannot read the releases of $repo"

  if [ -n "${LTH_VERSION:-}" ]; then
    printf '%s' "$LTH_VERSION" | grep -Eq '^v[0-9]+\.[0-9]+\.[0-9]+$' ||
      fail "LTH_VERSION is $LTH_VERSION: give a release as vX.Y.Z"
    printf '%s\n' "$tags" | grep -q "refs/tags/$LTH_VERSION\$" || fail "no release $LTH_VERSION in $repo"
    ref="$LTH_VERSION"
  else
    ref=$(latest "$tags")
    [ -z "$ref" ] || ref="v$ref"
  fi

  say "cloning ${ref:-main, with no release yet,} from $repo into $place"

  # Killed from here on (Ctrl-C, a closed terminal), the clone is taken back, so the line can run again.
  trap 'undo; exit 130' INT TERM HUP

  if ! git -c advice.detachedHead=false clone --quiet ${ref:+--branch "$ref"} "$repo" "$place"; then
    undo
    fail "cloning $repo failed"
  fi

  sh "$place/scripts/install.sh" || { undo; fail "installing ${ref:-main} failed: $place was removed"; }
  trap - INT TERM HUP
}

# Take back the clone from_pipe made, and only that: an empty folder that was there stays.
undo() {
  rm -rf "$place"
  [ -z "$existed" ] || mkdir -p "$place"
}

# Run from a clone: install that clone.
from_clone() {
  clone=$(cd "$(dirname "$0")/.." && pwd -P)
  [ -f "$clone/bin/lth.js" ] || fail "$clone is not a clone of lathe"

  # lth update moves only the clone in its own place.
  if [ "$(cd "$place" 2>/dev/null && pwd -P || true)" != "$clone" ] || [ -L "$place" ]; then
    say "note: $clone is not $place, so lth update will not move it: update it with git and run this script again"
  fi

  say "installing the dependencies in $clone"
  (cd "$clone" && npm ci --no-audit --no-fund >/dev/null) || fail "npm ci failed in $clone"

  say "running lth install"
  out=$(cd "$clone" && LTH_INSTALLER=1 node bin/lth.js install) || fail "lth install failed: $out"
  printf '%s\n' "$out"

  # lth install succeeds with lth not runnable yet (its folder off the PATH, another lth first): say what to do.
  ready=$(printf '%s' "$out" | node -e 'const l = JSON.parse(require("fs").readFileSync(0, "utf8")).data?.launcher; process.stdout.write(l && !l.ok ? l.detail : "")' 2>/dev/null || true)
  if [ -n "$ready" ]; then
    say "installed, but lth is not ready to run: $ready"
  else
    say "done: run lth version"
  fi
}

main() {
  need_tools

  # lathe's place, honouring XDG_DATA_HOME as lathe does: only an absolute one.
  case "${XDG_DATA_HOME:-}" in
    /*) place="$XDG_DATA_HOME/lth/source" ;;
    *) place="$HOME/.local/share/lth/source" ;;
  esac

  case "$0" in
    install.sh | */install.sh) from_clone ;;
    *) from_pipe ;;
  esac
}

main "$@"
