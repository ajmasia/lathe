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
- **The yes is kept apart, and only it counts.** lth records the list as the user said yes to it, with its own state. The hook
  uses the list only while the settings hold exactly that text, so one written by hand, swapped with its folder or brought from
  another machine allows nothing, and `lth doctor` says so. A path that came any other way is shown to the user as new.
- **The hook closes the plain ways round it too**: it denies a command that sets `read.allow` (a tool can fake a terminal), a
  file tool that would write the settings file or that record, and a shell command that names either, to read it too. This
  holds with no list. Settings are read with `lth config --user get`. Commands are read as plain text, and no list of
  spellings is ever whole: that is why the record, not this, is what the list rests on.

## Consequences
- The list is as strong as the read hook, not stronger: a script that hides what it does can forge the record, but it could
  already read the credential. That stays outside the threat model of ADR 0003.
- What the agent reads is in its context, and can leave through channels lathe does not see.
- The agent can no longer edit `~/.config/lathe/config.yaml` by hand, for any setting.
