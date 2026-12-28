/**
 * The git guard (ADR 0029): refuses the few git commands an agent runs by accident that go round lathe, a commit or a
 * push on the base branch, a force push without lease, merging a pull request and `git add --force`. It matches their
 * plain forms in a command's words, as the outbound scanner does, and parses no shell. What it cannot read goes through,
 * and so does everything in a repo lathe is not set up in.
 */
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { git } from "./git.ts";
import { localBase } from "./gitfacts.ts";
import { repoIdentity } from "./identity.ts";
import { gitSubcommand, programCalls, type Joined, type Subcommand } from "./outbound.ts";
import { repoConfigFile } from "./paths.ts";

/** A branch the checkout may be on; null for none the guard can name (a detached HEAD). */
type Branch = string | null;

/** The branches a checkout may be on where the command is, whether its last program worked or failed, and those it created. */
interface Checkout {
  worked: Set<Branch>;
  failed: Set<Branch>;
  created: Set<string>;
}

/** The checkouts a command's `git` has run in so far, by their top. */
type Checkouts = Map<string, Checkout>;

const hasRef = (dir: string, ref: string) => git(dir, "rev-parse", "--verify", "--quiet", ref).ok;

/** The checkout of `dir`, on the branch checked out now when the command had not touched it. */
function checkoutOf(dir: string, checkouts: Checkouts): Checkout {
  const top = git(dir, "rev-parse", "--show-toplevel").out;
  const known = checkouts.get(top);

  if (known) return known;

  const head = git(dir, "symbolic-ref", "--quiet", "HEAD");
  const branch = head.ok ? head.out.replace(/^refs\/heads\//, "") : null;
  const checkout: Checkout = { worked: new Set([branch]), failed: new Set([branch]), created: new Set() };

  checkouts.set(top, checkout);

  return checkout;
}

/** The branches a checkout may be on when a program joined so to the one before it runs. */
function branchesAt({ worked, failed }: Checkout, joined: Joined): Set<Branch> {
  if (joined === "&&") return worked;

  return joined === "||" ? failed : new Set([...worked, ...failed]);
}

/** Moves a checkout past one program: one that worked left it on `to` when it switches, one that failed left it as it was. */
function pass(checkout: Checkout, joined: Joined, to?: Branch): void {
  const { worked, failed } = checkout;
  const at = branchesAt(checkout, joined);

  // After `||` the program is skipped when the one before worked; after `&&`, when it failed.
  checkout.worked = new Set([...(joined === "||" ? worked : []), ...(to === undefined ? at : [to])]);
  checkout.failed = new Set([...(joined === "&&" ? failed : []), ...at]);
}

/** A command's words with its comment, its redirections (`2>&1`, `> log`, `&> log`) and its heredocs dropped: what git itself gets. */
function argumentsOf(words: string[]): string[] {
  const out: string[] = [];

  for (let i = 0; i < words.length; i++) {
    const w = words[i]!;

    if (w.startsWith("#")) break;

    if (w.startsWith("\0")) continue;

    const redirect = /^(.*?)(?:&|\d*)[<>]+(.*)$/.exec(w);

    if (!redirect) out.push(w);
    else {
      if (redirect[1]) out.push(redirect[1]);

      // Where it goes is the next word.
      if (!redirect[2]) i++;
    }
  }

  return out;
}

/** Options that take the next word as their value, by subcommand: that word is never an option itself. */
const VALUES: Record<string, RegExp> = {
  commit:
    /^(-[^-mFCctuS]*[mFCct]|--(message|file|author|date|template|fixup|squash|reuse-message|reedit-message|trailer|cleanup|pathspec-from-file))$/,
  push: /^(-[^-o]*o|--(push-option|repo|receive-pack|exec))$/,
};

/** The options among a subcommand's words: no value of one, nothing after `--` or in a comment. */
function optionsOf(name: string, words: string[]): string[] {
  const options: string[] = [];

  for (let i = 0; i < words.length; i++) {
    const w = words[i]!;

    if (w === "--" || w.startsWith("#")) break;

    if (w.startsWith("-")) options.push(w);

    if (VALUES[name]?.test(w)) i++;
  }

  return options;
}

/** Whether these options make git change nothing: a request for help, or a dry run (`-n` is one only for `add` and `push`). */
const harmless = (name: string, options: string[]) =>
  options.some((o) => o === "--help" || o === "-h" || o === "--dry-run" || ((name === "add" || name === "push") && /^-[^-o]*n/.test(o)));

/** An option of `git checkout` or `git switch` that creates a branch, alone or after others (`-qb`), with its name when it carries it. */
const CREATES = /^(?:-[qfmdl]*[bBcC]|--(?:create|force-create|orphan)(?:=|$))(.*)$/;

/** The branch a `git checkout` or `git switch` leaves the checkout on; undefined when it only restores files. */
function switchTarget(name: string, words: string[], dir: string, { created }: Checkout): Branch | undefined {
  for (const [i, w] of words.entries()) {
    if (w === "--") break;

    const create = CREATES.exec(w);

    if (!create) continue;

    const branch = create[1] || words[i + 1];

    if (branch === undefined) return null;

    created.add(branch);

    return branch;
  }

  if (words.includes("--detach") || words.includes("-")) return null;

  const [target, ...files] = words.filter((w) => !w.startsWith("-"));

  if (target === undefined || files.length > 0 || words.includes("--")) return undefined;

  // A `git switch` that works is on the branch it names; `git checkout` may name a file.
  if (name === "switch" || created.has(target) || hasRef(dir, `refs/heads/${target}`) || hasRef(dir, `refs/remotes/origin/${target}`))
    return target;

  return hasRef(dir, `${target}^{commit}`) ? null : undefined;
}

/** Options `git branch` creates a branch with; any other makes it list, rename, delete or configure one. */
const BRANCH_CREATES = /^(-[qft]+|--(quiet|force|create-reflog|no-track|track(=.*)?))$/;

/** Notes the branch a `git branch <name>` creates, which a later part of the command can switch to. */
function noteCreated(words: string[], { created }: Checkout): void {
  const name = words.find((w) => !w.startsWith("-"));

  if (name !== undefined && words.every((w) => !w.startsWith("-") || BRANCH_CREATES.test(w))) created.add(name);
}

interface Push {
  options: string[];
  /** The refspecs, after the remote. */
  refspecs: string[];
}

/** A push's arguments told apart: its options from its refspecs. */
function readPush(words: string[]): Push {
  const names: string[] = [];

  for (let i = 0; i < words.length; i++) {
    const w = words[i]!;

    if (!w.startsWith("-")) names.push(w);

    if (VALUES.push!.test(w)) i++;
  }

  return { options: optionsOf("push", words), refspecs: names.slice(1) };
}

const forces = ({ options, refspecs }: Push) =>
  options.some((o) => o === "--force" || o === "--mirror" || /^-[a-np-zA-Z]*f/.test(o)) || refspecs.some((r) => r.startsWith("+"));

/** The branch a push with no refspec updates, as git's own `push.default` and upstream say. */
function defaultTarget(dir: string, branch: string): string | undefined {
  const target = git(dir, "rev-parse", "--symbolic-full-name", `${branch}@{push}`);

  return target.ok ? target.out.replace(/^refs\/remotes\/[^/]+\//, "") : undefined;
}

/** Whether a push from `current` updates the base branch: named by a refspec, among all the branches, or the one a bare push sends. */
function pushesBase({ options, refspecs }: Push, base: string, dir: string, current: Branch): boolean {
  if (options.some((o) => o === "--all" || o === "--branches")) return true;

  if (refspecs.length === 0) {
    // With --tags and no refspec, git pushes the tags alone.
    if (current === null || options.includes("--tags")) return false;

    return current === base || defaultTarget(dir, current) === base;
  }

  return refspecs.some((refspec) => {
    const target = refspec.slice(refspec.indexOf(":") + 1).replace(/^refs\/heads\//, "");

    return (target === "HEAD" || target === "@" ? current : target) === base;
  });
}

const FORCE_PUSH =
  "This would force push without a lease, which can drop commits someone else pushed. Recover: run git push --force-with-lease on the task's branch, or lth work push --force for a task lathe started.";

const FORCE_ADD =
  "This would add an ignored file by force. Recover: run git add without --force; if the file belongs in the repo, change the .gitignore rule that leaves it out, in the same change.";

const MERGE =
  "This would merge a pull request, and only the user merges. Recover: follow its CI with lth pr checks <issue>, tell the user it is ready, and run lth work done <issue> after they merge.";

const commitOnBase = (base: string) =>
  `This would commit on ${base}, the base branch, which changes only through a pull request. Recover: run lth work start <issue> for the task's branch, or git switch -c <type>/<slug> to take these changes to a branch, and commit there.`;

const pushToBase = (base: string) =>
  `This would push to ${base}, the base branch, which changes only through a pull request. Recover: push the task's branch with lth work push <issue>, then open its pull request with lth pr create <issue>.`;

/** Added when the branch depends on whether a switch earlier in the command works. */
const UNSURE =
  " The command switches branch before it, and goes on even if that fails: join the two with &&, or run the switch on its own first.";

/** The git subcommands the guard reads: any other goes through with nothing asked of the repo. */
const GUARDED = new Set(["add", "branch", "checkout", "commit", "push", "switch"]);

/** Why a commit or a push is refused when the checkout may be on any of `branches`. */
function baseProblem(push: Push | undefined, dir: string, branches: Set<Branch>): string | undefined {
  // A repo with no commit yet has no branch to work on but its first.
  if (!hasRef(dir, "HEAD")) return undefined;

  const base = localBase(dir);

  if (base === undefined) return undefined;

  const onBase = [...branches].filter((branch) => (push ? pushesBase(push, base, dir, branch) : branch === base));

  if (onBase.length === 0) return undefined;

  return (push ? pushToBase(base) : commitOnBase(base)) + (onBase.length < branches.size ? UNSURE : "");
}

/** What the guard makes of one git subcommand: why it is refused, or the branch it switches to. */
interface Reading {
  problem?: string;
  to?: Branch;
}

function readSubcommand({ name, words: all }: Subcommand, dir: string, checkout: Checkout, joined: Joined): Reading {
  // A commit's words hold its message, where `#` and `>` are text; only its options are read.
  const words = name === "commit" ? all : argumentsOf(all);
  const options = optionsOf(name, words);

  if (harmless(name, options)) return {};

  if (name === "add") return options.some((o) => o === "--force" || /^-[a-zA-Z]*f/.test(o)) ? { problem: FORCE_ADD } : {};

  if (name === "branch") noteCreated(words, checkout);

  if (name === "checkout" || name === "switch") return { to: switchTarget(name, words, dir, checkout) };

  if (name !== "commit" && name !== "push") return {};

  const push = name === "push" ? readPush(words) : undefined;

  if (push && forces(push)) return { problem: FORCE_PUSH };

  return { problem: baseProblem(push, dir, branchesAt(checkout, joined)) };
}

/** Whether the words after `gh` merge a pull request. */
function mergesPull(words: string[]): boolean {
  const names = words.filter((w, i) => !w.startsWith("-") && words[i - 1] !== "-R" && words[i - 1] !== "--repo");

  return names[0] === "pr" && names[1] === "merge" && !words.includes("--help");
}

/** Whether lathe is set up in the repo of `dir`: the guard holds only there. */
function configured(dir: string): boolean {
  try {
    return existsSync(repoConfigFile(repoIdentity(dir).id));
  } catch {
    return false;
  }
}

/** Why the first git command the guard refuses in a shell command is refused, and what to run instead; undefined when all go through. */
export function gitGuardProblem(command: string, cwd: string): string | undefined {
  const checkouts: Checkouts = new Map();

  for (const program of programCalls(command)) {
    const [name = "", ...words] = program.words;

    if ((name === "gh" || name.endsWith("/gh")) && mergesPull(words) && configured(resolve(cwd, program.cd ?? "."))) return MERGE;

    const sub = gitSubcommand(program);
    const dir = resolve(cwd, sub?.dir ?? ".");
    const read = sub && !sub.elsewhere && GUARDED.has(sub.name) && configured(dir);
    const checkout = read ? checkoutOf(dir, checkouts) : undefined;
    const { problem, to } = read && checkout ? readSubcommand(sub, dir, checkout, program.joined) : {};

    if (problem) return problem;

    for (const each of checkouts.values()) pass(each, program.joined, each === checkout ? to : undefined);
  }

  return undefined;
}
