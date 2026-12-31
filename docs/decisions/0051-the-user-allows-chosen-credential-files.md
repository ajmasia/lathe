# 0051. The user lets the agent read chosen credential files

- Status: accepted · 2026-12-31 · amends ADR 0003

## Context
The read hook is installed at user level, so it denies credential files in every session, also in repos lathe is not set
up in. Some of those files are tokens the user made for the agent to use, and nothing could except one (#364).

A list of exceptions is worth only as much as what keeps the agent from adding to it. `--approve <hash>` does not: lth
prints the hash, so the agent could give it without the user. ADR 0003 rules out approvals in the terminal, as a
mechanism against a model that escapes. Here the agent would not have to escape: a denial that names the setting is
an invitation to change it.

## Decision
- **`read.allow`, in the user's own settings only**, lists exact paths of files. In a repo's config or the settings a team
  shares it is refused, and has no effect when written by hand. A glob, a folder, a link or a missing file is refused.
- **Only reads.** A file tool that would write an allowed file is denied as before. A shell command cannot be told apart, so
  one that names the file goes through.
- **A path is not what it leads to.** An allowed path that becomes a link to another credential is denied, and so is a
  command that also names a credential not in the list, or a glob.
- **It fails closed, whole.** One entry lathe cannot use, a file no longer there included, leaves nothing allowed; the denial
  and `lth doctor` say which.
- **It changes with the user's yes in a terminal.** `lth config --user set read.allow` shows on `/dev/tty` what goes and what
  comes, and waits for a typed yes. An agent's commands have no terminal: there it changes nothing and gives the command
  for the user to run. This is the one approval in the terminal, for this setting alone.
- **The hook closes the plain ways round it**: it denies a command that sets `read.allow` (a tool can fake a terminal), a file
  tool that would write the settings file, and a shell command that names it, to read it too, or that moves, copies over,
  links or removes its folder. This holds with no list, or the first entry could be added so. Settings are read with
  `lth config --user get`.

## Consequences
- The list is as strong as the read hook, not stronger: a script that hides what it does can change the file, but it could
  already read the credential. That stays outside the threat model of ADR 0003.
- What the agent reads is in its context, and can leave through channels lathe does not see.
- The agent can no longer edit `~/.config/lathe/config.yaml` by hand, for any setting.
