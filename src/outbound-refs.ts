/**
 * What a `git push` sends, told from its words and git's settings: the commits it starts from and the names it
 * creates. No shell is parsed (ADR 0003): whenever what goes out is in doubt, the answer is every branch.
 */
import { gitRaw } from "./git.ts";
import type { GitCall, ProgramCall, Subcommand } from "./outbound.ts";

/** Options that take the next word as their value, by subcommand: that word is never an option itself. */
const VALUES: Record<string, RegExp> = {
  commit:
    /^(-[^-mFCctuS]*[mFCct]|--(message|file|author|date|template|fixup|squash|reuse-message|reedit-message|trailer|cleanup|pathspec-from-file))$/,
  push: /^(-[^-o]*o|--(push-option|recurse-submodules|repo|receive-pack|exec))$/,
};

/** The options among a subcommand's words: no value of one, nothing after `--` or in a comment. */
export function optionsOf(name: string, words: string[]): string[] {
  const options: string[] = [];

  for (let i = 0; i < words.length; i++) {
    const w = words[i]!;

    if (w === "--" || w.startsWith("#")) break;

    if (w.startsWith("-")) options.push(w);

    if (VALUES[name]?.test(w)) i++;
  }

  return options;
}

export interface Push {
  options: string[];
  /** The refspecs, after the remote. */
  refspecs: string[];
}

/** A push's arguments told apart: its options from its refspecs. */
export function readPush(words: string[]): Push {
  const names: string[] = [];

  for (let i = 0; i < words.length; i++) {
    const w = words[i]!;

    if (!w.startsWith("-")) names.push(w);

    if (VALUES.push!.test(w)) i++;
  }

  return { options: optionsOf("push", words), refspecs: names.slice(1) };
}

/** Git subcommands that only read, whatever their words. */
const READS = new Set([
  "blame",
  "cat-file",
  "describe",
  "diff",
  "for-each-ref",
  "grep",
  "log",
  "ls-files",
  "ls-remote",
  "ls-tree",
  "merge-base",
  "rev-list",
  "rev-parse",
  "shortlog",
  "show",
  "show-ref",
  "status",
]);

/** The words `git branch` and `git remote` only list with. */
const LISTS = /^(-[avrl]+|--(all|list|remotes|show-current|verbose))$/;

/**
 * Whether a commit's message is in its words, or the one it amends already had. Any other is written by git, maybe from
 * another branch's commits (`-C`, a squash merge), and the check of the commit does not see it.
 */
function givesMessage(words: string[]): boolean {
  const options = optionsOf("commit", words);

  if (options.some((o) => /^-[^-CcFmtuS]*[mF]/.test(o) || /^--(message|file)(=|$)/.test(o))) return true;

  return options.includes("--amend") && options.includes("--no-edit") && !options.some((o) => /^(-[^-]*[Cc]|--re)/.test(o));
}

/**
 * Whether a program cannot change what a push after it sends: `cd`, `git add`, `git commit` with its message (checked as a commit
 * of its own), a git command that only reads, or a comment. Any other may bring in another branch's commits, as a merge or a
 * switch does.
 */
export function keepsBranches({ words }: ProgramCall, git: Subcommand | undefined): boolean {
  if (!git) return words[0] === "cd" || words[0]?.startsWith("#") === true;

  if (git.name === "branch" || git.name === "remote") return git.words.every((w) => LISTS.test(w));

  if (git.name === "commit") return givesMessage(git.words);

  return git.name === "add" || READS.has(git.name);
}

/** What a push sends. */
export interface Carried {
  /** Every local branch may go out, not only `starts`. */
  every: boolean;
  /** The commits it names. */
  starts: string[];
  /** The names it gives on the remote, as far as its words say. */
  names: string[];
  /** Every name in its refspecs, either side: a tag of that name goes with its message. */
  tags: string[];
}

/** A word the shell may turn into others, or that may start a comment or a heredoc: what git gets is not known. */
const UNREAD = /[$`*?[{]|^[#^]|^<<$/;

/** Options that send no branch the refspecs or the settings do not. Any other, a shortened `--all` too, is a doubt. */
const NARROW =
  /^(-[dfnquv46]*(o.*)?|--(no-)?(atomic|follow-tags|force|force-if-includes|force-with-lease|porcelain|progress|prune|quiet|recurse-submodules|set-upstream|signed|thin|verbose|verify)(=.*)?|--(delete|dry-run|ipv4|ipv6|tags)|--(push-option|repo|receive-pack|exec)(=.*)?)$/;

/** `push.default` values that send the current branch alone, or nothing. */
const ALONE = new Set(["", "simple", "current", "upstream", "tracking", "nothing"]);

const commitOf = (cwd: string, rev: string) => gitRaw(cwd, "rev-parse", "--verify", "--quiet", "--end-of-options", `${rev}^{commit}`);

/** Whether git's settings may make a push with no refspec send more than the current branch. */
function settingsSendMore(cwd: string): boolean {
  if (!ALONE.has(gitRaw(cwd, "config", "push.default").out.trim())) return true;

  // `key\nvalue\0` each; a key with no value is a true one.
  const remotes = gitRaw(cwd, "config", "-z", "--get-regexp", "^remote\\..*\\.(push|mirror)$");

  if (!remotes.ok && remotes.err) return true;

  return remotes.out
    .split("\0")
    .filter(Boolean)
    .some((entry) => !/\.mirror\n(false|no|off|0|)$/i.test(entry));
}

/** The refspecs that send something, as their two sides; undefined for one that sends every matching branch (`:`). */
function sent({ options, refspecs }: Push): ({ src: string; dst?: string } | undefined)[] {
  if (options.some((o) => o === "--delete" || /^-[^-o]*d/.test(o))) return [];

  const out: ({ src: string; dst?: string } | undefined)[] = [];

  for (let i = 0; i < refspecs.length; i++) {
    // `tag v1` is short for the tag's own refspec.
    if (refspecs[i] === "tag" && refspecs[i + 1] !== undefined) {
      out.push({ src: `refs/tags/${refspecs[++i]}` });

      continue;
    }

    const refspec = refspecs[i]!.replace(/^\+/, "");
    const colon = refspec.lastIndexOf(":");

    if (colon < 0) out.push({ src: refspec });
    else if (colon > 0) out.push({ src: refspec.slice(0, colon), dst: refspec.slice(colon + 1) });
    else if (refspec === ":") out.push(undefined);
  }

  return out;
}

/** What a push sends, as its words, what ran before it and git's settings say. */
export function carriedBy(cwd: string, call: GitCall): Carried {
  const push = readPush(call.words);
  const specs = sent(push);
  const unread = call.words.some((w) => UNREAD.test(w)) || !push.options.every((o) => NARROW.test(o));
  const current = () => gitRaw(cwd, "symbolic-ref", "--quiet", "--short", "HEAD").out.trim();

  // A commit just before it ends a merge under way, and so brings in the branch merged.
  const merges = call.committed === true && gitRaw(cwd, "rev-parse", "--verify", "--quiet", "MERGE_HEAD").ok;
  const unsure = call.unsure === true || merges;

  if (push.refspecs.length === 0) {
    const head = commitOf(cwd, "HEAD");

    return {
      every: unread || unsure || settingsSendMore(cwd),
      starts: head.ok ? [head.out.trim()] : [],
      names: [current()].filter(Boolean),
      tags: [],
    };
  }

  // One that only deletes sends no branch, whatever ran before it.
  const carried: Carried = { every: unread || (unsure && specs.length > 0), starts: [], names: [], tags: [] };

  for (const spec of specs) {
    const commit = spec && commitOf(cwd, spec.src);

    if (commit?.ok) carried.starts.push(commit.out.trim());
    else carried.every = true;

    if (!spec) continue;

    carried.tags.push(spec.src, ...(spec.dst === undefined ? [] : [spec.dst]));

    const name = spec.dst ?? spec.src;

    carried.names.push(name === "HEAD" || name === "@" ? current() : name);
  }

  return carried;
}
