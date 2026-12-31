# Security

lathe defends against **accidents**, not against a model trying to escape: a secret in a commit, an internal name or
a home path in a pull request, something published without you seeing it, a commit on the base branch. It does so
with a few small pieces and no shell parser ([ADR 0003](decisions/0003-security-model.md)).

## The read hook

A hook installed in the agent denies reading credential files: SSH and GPG keys, cloud and registry credentials,
environment files, token files and the agent's own credentials. It covers the agent's file tools, and matches the
same paths as plain text in shell commands. It **fails closed**: if the hook itself fails, the read is denied. It
still runs where the organisation's managed settings make the agent ignore permission rules.

In a shell command, a word such as `event.key` or `items[0].key` is taken for code, not a key file, unless a file it
names is in the current folder or one a `cd` of the command leads to. The hook does not parse the shell, so a key with
such a name can still be read after a `cd` it cannot follow, or through `find`.

You can let the agent read files you choose with `read.allow`
([Configuration](configuration.md#credential-files-the-agent-may-read), [ADR 0051](decisions/0051-the-user-allows-chosen-credential-files.md)).
Only you can change that list. It asks for a yes typed in a terminal, which the agent's commands do not have, and lathe records
what you said yes to: a list changed any other way allows nothing. The hook also denies the agent a command that sets the
list, a file tool that would write `~/.config/lathe/config.yaml`, and a shell command that names that file. An allowed path
covers that file alone, never what it could be linked to, and a file tool still cannot write it. A script that hides what it
does can get round this, as it can round the read hook itself.

## The git guard

The same hook refuses, in a repo lathe is set up in ([ADR 0029](decisions/0029-a-git-guard-in-the-hook.md)):

- a commit or a push on the base branch;
- a force push without a lease;
- merging a pull request: only you merge;
- `git add --force`;
- a commit on the branch of a task handed over from this machine, until it is taken back.

It reads commands as plain text, follows a `cd`, `git -C` and a switch of branch joined by `&&` earlier in the same
command, and fails open: a command it cannot read goes through. A repo with no lathe config, yours or shared, is not guarded.

## The local environment stays local

`lth env` runs a repo's app on this machine only. When an `env.*` setting is saved, and again before it runs, lathe
refuses a URL whose host is not `localhost`, `127.0.0.1`, `[::1]` or a `*.localhost` host, and a command that holds
such a URL (or a database URL that names such a host in its query), runs `ssh`, `kubectl` or `helm`, or copies to or from another host with `scp` or `rsync`. It reads the
command as plain text: a script that reaches another host by itself is not seen.

`lth capture` opens only a page of `env.url`, in a headless Chromium with none of your sessions. That browser reaches
this machine only: a redirect to another host fails, and what a page asks of one does not load. The scanner cannot read
an image, so your review of a screenshot is its only check
([ADR 0034](decisions/0034-screenshots-of-the-interface.md)): the pull request's preview lists each one, and what is
uploaded is exactly the bytes you approved. An attachment uploaded to GitHub cannot be deleted from here.

`lth check` walks a flow in that same browser. The flow is data: a step lathe does not know, or a page that is not one of
`env.url`, is refused before the browser starts, and nothing in it runs as code. What the page says goes to the task's
evidence on one line and cut, a request without its query or credentials, and never what a `fill` typed. Why a step failed
is said in lathe's words, as the browser's error may hold what the page shows. The console's errors are kept as the page
wrote them, so walk flows with test data only
([ADR 0038](decisions/0038-flows-walked-in-the-browser.md)).

## What leaves is scanned

Every commit and push lathe makes (their content, messages and branch names) and every comment, pull request,
issue and closing note it publishes goes through the outbound scanner first. It looks for secrets (with gitleaks too,
when it is installed), home paths, your identity (name, email, user name, host name) and the words you keep in your
own list ([Configuration](configuration.md)). A finding stops the publication and says what kind of thing it found
and where, without repeating it. If the scanner itself fails, the publication goes ahead with a loud warning,
recorded in the task's event log.

A push is read from every local branch, as what a shell command sends is not always plain. Two are read only from the
branch they name, with every unpushed commit it reaches: `lth work push`, and a command that is nothing but
`git push <remote> <branch>` or `<branch>:<name>`, with at most `-u`, `--set-upstream`, `--force-with-lease` or
`--force`. The tags git's settings add are read too.

## Nothing is published without your preview

Every comment, issue, pull request and closing note is first a preview of its exact text and where it goes. It
answers with a hash, and only the same command with `--approve <hash>` publishes it: a changed text needs a new
preview. A push goes through the scanner, not a preview: the pull request that shows it does. The exception is a wiki
kept in a repo that is public, or whose readers the forge does not say
([ADR 0046](decisions/0046-a-wiki-others-may-read-is-shown-before-its-push.md)): `lth work push` first shows each text of
it that any unpushed commit holds, one taken out later included, with the second review, and pushes only with the hash you
approved. With the repo's
`approvals` set to `policy`, lathe publishes a merged pull request's closing summary itself and reports it
([ADR 0023](decisions/0023-an-approval-policy.md)); everything else still waits for you, the wiki's texts included.

## Text written by others

What other people wrote in an issue and its comments reaches the agent through `lth issue` only as a summary made in
a clean context, with anything that reads like an instruction flagged. The agent never acts on a flagged part
without your OK. An agreement or a handover by someone else is the exception, since you accept its exact words: you see it
whole, with its author and what was flagged, and it counts for that one task only after your yes. An author who cannot
write to the repo is refused, lathe says when it cannot tell, and a text edited after your yes needs another
([ADR 0047](decisions/0047-others-agreements-and-handovers.md)). What goes to a public destination or another audience gets a second review the same way before
its preview.

## Settings a team shares

A project's `lathe.yaml` ([Configuration](configuration.md#shared-with-the-team)) is written by others, so lathe takes from it
only what cannot weaken what you decided ([ADR 0049](decisions/0049-shared-settings-are-read-from-the-base.md)):

- **Only the keys on its list.** Approvals, permissions, tokens, the scanner's lists and anything else of yours have no
  effect there, and `lth doctor` names them.
- **Your sensitive paths stay.** Its `risk.tier2` adds to yours and takes none away.
- **A branch cannot change its own review.** In the repo the file is read from the base as origin has it, so a branch that
  edits it changes neither its risk tier nor what lathe runs for it. The git guard covers the branch it is read from as well as
  the base, when they differ, also while the file cannot be used.
- **Its commands wait for you.** Each command, and each external adapter, runs only after `lth config accept` has shown
  you its exact text and you have accepted it on that machine. One that changes is asked about again. A task's session cannot
  accept one. A command with characters that hide text, and a branch name a shell could read as code, are refused.

Beside a wiki outside the repo no pull request guards the file: whoever can write to the folder can change it, its
sensitive paths included. Its commands still wait for you.

## Nothing in the repo

lathe writes nothing in the repos it works on ([ADR 0002](decisions/0002-nothing-in-the-repo.md)): its config, the
tasks' work files, state and event logs, and the scanner's lists live under your own directories. The exceptions are
what the project chose to keep in its repo ([ADR 0043](decisions/0043-a-projects-wiki-and-shared-settings.md)), which goes
in only through a pull request: its wiki, with a public repo asked about twice ([The knowledge vault](vault.md)), the
settings its team shares beside it, and the agent instructions setup offers when it has none, on a branch of their own once you approve their exact text.

## What it does not cover

What is already in the agent's context can still leave through channels lathe does not see; only a sandbox with
restricted network stops that, and `lth doctor` says where there is none. A script, an alias or a variable can get
round the git guard: it guards against accidents, not against a determined agent.

A `git push` by hand, by you or the agent, goes through the scanner but not through the preview of a public repo's wiki:
only `lth work push` shows it. What such a push carried counts as published from then on.
