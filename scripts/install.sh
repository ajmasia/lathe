#!/bin/sh
# lathe's installer (#219, ADR 0031), run from a clone of lathe:
#
#   git clone --branch <release> <lathe's git URL> ~/.local/share/lth/source
#   ~/.local/share/lth/source/scripts/install.sh
#
# (with XDG_DATA_HOME set, the clone goes in $XDG_DATA_HOME/lth/source instead).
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

main() {
  need_tools

  clone=$(cd "$(dirname "$0")/.." && pwd -P)
  [ -f "$clone/bin/lth.js" ] || fail "$clone is not a clone of lathe"

  # lth update moves only the clone in its own place (honouring XDG_DATA_HOME, as lathe does).
  place="${XDG_DATA_HOME:-$HOME/.local/share}/lth/source"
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

main "$@"
