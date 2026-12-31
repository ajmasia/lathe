/**
 * The project wiki's schema (#152): the `AGENTS.md` lathe writes once in the wiki's folder, as Karpathy's
 * LLM wiki keeps one, the same in a repo and outside it. It tells an agent what each layer is, a page's shape, and
 * the exact lines of the index and the log; `lth vault wiki` writes by it. The user may change it: lathe never writes it again.
 */
export const SCHEMA = `# The project wiki

This file is the guide to the project's wiki, for this folder only. It is not the repo's instructions, which are in
the \`AGENTS.md\` at the repo's root when it has one.

This folder is the project's knowledge, kept by agents as an LLM wiki: what each task taught, compiled into
pages an agent reads before working. lathe writes it (\`lth vault wiki\`, \`lth vault source\`, \`lth work close\`, or
\`lth vault note\` when this folder is in the repo); this file says how. lathe writes it once and never again: change it as you need.

## Layers

- \`raw/\`: the sources, never edited by an agent. A task's note in \`raw/Features/\` or \`raw/Bugs/\`
  (\`<issue> - <title>.md\`, written by \`lth work close\` or \`lth vault note\`, with its retro), research in
  \`raw/Research/\` and decisions in \`raw/Decisions/\` (\`lth vault source\`). A source is added, never rewritten.
- \`wiki/\`: the pages, written by agents from the sources, only through \`lth vault wiki\`, after the user's OK
  on their preview, or in the repo on the pull request that carries them.
  Read \`wiki/index.md\` first, then only the pages a task touches.

## A page

\`wiki/<page>.md\`, its name a slug (\`[a-z0-9-]\`), one topic per page:

- \`# <Title>\`, then one line on what it answers and where its code lives.
- \`## <Section>\`s for what holds now, in short bullets: the rules, the settings, the layout, the commands.
- \`## Traps\`: what went wrong or nearly did, and what is still open.
- Cross-links to other pages as \`[[page]]\`, to sources as \`[[<source name>]]\`.
- Last, set by lathe: \`Sources: [[<source>]]\`, the source of its last change, and
  \`Earlier sources: [[<source>]], …\`, the ones before it, newest first; one no longer in \`raw/\` is dropped.

A page says what is true now: a change rewrites the part it changes, and its history stays in the sources.

## Ingesting a task

Outside the repo, when a task closes: every page its note touches is proposed together in one preview, first a
summary (each page new or changed, and what changes), then each page's text. Only the pages the user approves are
written. In the repo, before the task's review: its note and those pages are commits of its branch, and the user
approves them on the pull request.

## index.md

One line per page, kept by lathe: \`- [[page]] — what it answers\`. In the repo, \`index.md\` and \`log.md\` are not in git:
lathe rebuilds both from \`wiki/.entries/\`, one file per write, whenever it reads the wiki. Without lathe, read those
files, or list the pages.

## log.md

One line per write, appended by lathe, newest last: \`- <date> · [[page]] · [[source]] (new|updated)\`.
`;
