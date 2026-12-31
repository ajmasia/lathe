# 0044. lathe's settings live in `~/.config/lathe`

- Status: accepted · 2026-12-31 · amends ADR 0002 and ADR 0005 (the settings folder)

## Context
ADR 0002 put the settings in `~/.config/lth`, after the command. The ClickUp token went to `~/.config/lathe`. Two
folders for one tool, and the one that holds almost everything is hard to find for someone who knows it as lathe
(#347). Machines in use have settings in the old one, and the scanner's lists among them: reading an empty new folder
would let the user's private words out.

## Decision
- **One folder, `~/.config/lathe`** (under `$XDG_CONFIG_HOME` when set): `config.yaml`, `repos/<id>.yaml`, `scanner/` and
  the ClickUp token. `~/.config/lth` in ADR 0002 and ADR 0005 now reads `~/.config/lathe`. The command is still
  `lth`, and `~/.local/share/lth` and `~/.local/state/lth` stay: they hold open worktrees and tasks, by absolute path.
- **Copied once, by whatever needs a setting first**, a hook included. Every path to a setting comes from
  `src/settings.ts`, which makes the copy before it answers. Only what lathe reads is copied (`config.yaml`,
  `repos/`, `scanner/`), with its permissions; a link out of the old folder stays a link. A mark in the new folder
  says the copy is whole, and the old folder is not read for settings again. The token is never opened.
- **Whole or not at all.** Each file is written beside its place and linked into it, which never replaces one already
  there, so a copy that stops is taken up by the next command and two at once need no lock.
- **The old folder is only read.** The user removes it; `lth doctor` says when that loses nothing.
- **A difference stops lathe.** A file in both folders with different content is named and neither is changed: lathe
  cannot know which one is right. Until it is settled every command that needs a setting refuses, the git guard
  holds, and the hook denies commits and pushes instead of letting them through unscanned, as a failed scan
  otherwise does (ADR 0003).

## Consequences
- An older lathe keeps using the old folder: what it changes there after the copy is not carried over. `lth doctor`
  names those files, and says to keep the folder while the installed copy is an older one.
- Going back to a version before this one finds the old folder as it was, if it is still there.
- The home must be on a file system with hard links; without them the copy fails with an error, and copying the files
  by hand is enough.
