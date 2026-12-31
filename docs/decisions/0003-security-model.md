# 0003. Security against accidents: four small pieces

- Status: accepted · 2026-12-14 · preview amended by ADR 0023 · amended by ADR 0029 (a git guard) · text by others the user accepts amended by ADR 0047 · credential files the user allows, and their approval in a terminal, amended by ADR 0051

## Context
ai-rig grew a mechanism for every possible leak: shell parsers in front of git, permission policies,
switch files, guards per tool. The parsers never converged under review, and on a machine whose
managed settings tell the agent to ignore any permission rule but the organisation's, all of it was
ignored anyway.

The threat lathe defends against is **accidents**, not a model trying to escape: a secret in a
commit, an internal name, a link to a private tracker or a home path in a pull request, something
published without the user seeing it. Like rsc, lathe protects against accidents and relies on the
platform for the rest.

## Decision
Security is four small pieces and no shell parser:

1. **A read hook** that denies reading credential files (SSH and GPG keys, cloud and registry
   credentials, `.env` files, token files, the agent's own credentials). It covers the file tools,
   and in shell commands it matches the same paths as plain text. It **fails closed**: an error in the
   hook denies. It is the one indispensable piece, because it is a hook, and hooks still run where
   permission rules are ignored.
2. **A scanner of what leaves**: secrets, home paths, the user's identity (name, email, user name,
   host name) and a word list the user keeps outside any repo. It checks commits and pushes (their
   real content and messages, branch names) and every comment, pull request, issue and closing note
   lathe publishes. If the scanner itself fails, the publication goes ahead, **loudly**: a visible
   warning and an entry in the task's event log, never in silence.
3. **A security subagent** with a clean context and no tools, used only where text crosses an
   audience:
   - on the way in, it summarises text written by people other than the user (issues, comments,
     reviews) and flags anything that reads like instructions. The main agent works from that
     summary;
   - on the way out, it reviews what goes to a public destination or to another audience (a public
     repo, a forge other than the tracker's).

   It is not used on the user's own issues in their own repos.
4. **The user's preview**: nothing is published before the user has seen it.

Hooks are lathe's own, with no dependency. The known failures of kiteguard, railgun and Safety Guard
become test cases.

## Consequences
- What is already in the agent's context can still leak through channels lathe does not see. Only a
  sandbox with restricted network stops that; `lth doctor` says where there is none.
- No token of lathe's own, no approvals in the terminal, no registry of hashes, no blocking of the
  agent's connectors: each was a mechanism against a model that escapes, which is not the threat.
- The read hook runs a stable copy of lathe, the committed HEAD `lth install` copied outside any repo
  (#111), not the checkout lathe is built in: a change there that does not load would otherwise block
  every session on the machine. It fails closed on its own copy; `lth doctor` says when the copy and
  the checkout differ.
