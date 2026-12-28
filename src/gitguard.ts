/**
 * The git guard (ADR 0029): refuses the few git commands an agent runs by accident that go round lathe, a commit or a
 * push on the base branch, a force push without lease, merging a pull request and `git add --force`. It matches their
 * plain forms in a command's words, as the outbound scanner does, and parses no shell. What it cannot read goes through,
 * and so does everything in a repo lathe is not set up in.
 */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { git } from "./git.ts";
import { localBase } from "./gitfacts.ts";
import { repoIdentity } from "./identity.ts";
import { gitSubcommand, programCalls, type Subcommand } from "./outbound.ts";
import { repoConfigFile } from "./paths.ts";

/** The branches the command itself switches to, by the checkout's top; null when it leaves for one the guard cannot name. */
type Switched = Map<string, string | null>;

const hasRef = (dir: string, ref: string) => git(dir, "rev-parse", "--verify", "--quiet", ref).ok;

/** The branch a command's `git` runs on: the one an earlier part switches to, or the one checked out; undefined when none is known. */
function branchOf(dir: string, switched: Switched): string | undefined {
  const top = git(dir, "rev-parse", "--show-toplevel").out;

  if (switched.has(top)) return switched.get(top) ?? undefined;

  const head = git(dir, "symbolic-ref", "--quiet", "HEAD");

  return head.ok ? head.out.replace(/^refs\/heads\//, "") : undefined;
}

/** A command's words with its comment, its redirections (`2>&1`, `> log`) and its heredocs dropped: what git itself gets. */
function argumentsOf(words: string[]): string[] {
  const out: string[] = [];

  for (let i = 0; i < words.length; i++) {
    const w = words[i]!;

    if (w.startsWith("#")) break;

    if (w.startsWith("\0")) continue;

    const redirect = /^(.*?)\d*[<>]+(.*)$/.exec(w);

    if (!redirect) out.push(w);
    else {
      if (redirect[1]) out.push(redirect[1]);

      // Where it goes is the next word.
      if (!redirect[2]) i++;
    }
  }

  return out;
}

/** Options of `git checkout` and `git switch` that name the branch they create, in the next word. */
const CREATES = new Set(["-b", "-B", "-c", "-C", "--create", "--force-create", "--orphan"]);

/** Notes the branch a `git checkout` or `git switch` leaves the checkout on; one that only restores files changes nothing. */
function noteSwitch(words: string[], dir: string, switched: Switched): void {
  const top = git(dir, "rev-parse", "--show-toplevel").out;
  const created = words.findIndex((w) => CREATES.has(w));

  if (created >= 0) {
    switched.set(top, words[created + 1] ?? null);

    return;
  }

  if (words.includes("--detach") || words.includes("-")) {
    switched.set(top, null);

    return;
  }

  const [target, ...files] = words.filter((w) => !w.startsWith("-"));

  if (target === undefined || files.length > 0 || words.includes("--")) return;

  if (hasRef(dir, `refs/heads/${target}`) || hasRef(dir, `refs/remotes/origin/${target}`)) switched.set(top, target);
  else if (hasRef(dir, `${target}^{commit}`)) switched.set(top, null);
}

/** Options of `git push` that take the next word as their value. */
const PUSH_VALUES = new Set(["-o", "--push-option", "--repo", "--receive-pack", "--exec"]);

interface Push {
  options: string[];
  /** The refspecs, after the remote. */
  refspecs: string[];
}

/** A push's arguments told apart: its options from its refspecs. */
function readPush(words: string[]): Push {
  const options: string[] = [];
  const names: string[] = [];

  for (let i = 0; i < words.length; i++) {
    const w = words[i]!;

    if (w.startsWith("-")) options.push(w);
    else names.push(w);

    if (PUSH_VALUES.has(w)) i++;
  }

  return { options, refspecs: names.slice(1) };
}

const forces = ({ options, refspecs }: Push) =>
  options.some((o) => o === "--force" || o === "--mirror" || /^-[a-np-zA-Z]*f/.test(o)) || refspecs.some((r) => r.startsWith("+"));

/** The branch a push with no refspec updates, as git's own `push.default` and upstream say. */
function defaultTarget(dir: string, branch: string): string | undefined {
  const target = git(dir, "rev-parse", "--symbolic-full-name", `${branch}@{push}`);

  return target.ok ? target.out.replace(/^refs\/remotes\/[^/]+\//, "") : undefined;
}

/** Whether a push updates the base branch: named by a refspec, among all the branches, or the one a bare push sends. */
function pushesBase({ options, refspecs }: Push, base: string, dir: string, switched: Switched): boolean {
  if (options.some((o) => o === "--all" || o === "--branches")) return true;

  const current = branchOf(dir, switched);

  if (refspecs.length === 0) {
    // With --tags and no refspec, git pushes the tags alone.
    if (current === undefined || options.includes("--tags")) return false;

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

/** The git subcommands the guard reads: any other goes through with nothing asked of the repo. */
const GUARDED = new Set(["add", "checkout", "commit", "push", "switch"]);

/** Why one git subcommand is refused, noting the branch it switches to. */
function subcommandProblem({ name, words: all }: Subcommand, dir: string, switched: Switched): string | undefined {
  // A commit's words hold its message, where `#` and `>` are text; only its --dry-run is read below.
  const words = name === "commit" ? all : argumentsOf(all);

  if (name === "add") {
    const options = words.includes("--") ? words.slice(0, words.indexOf("--")) : words;

    return options.some((w) => w === "--force" || /^-[a-zA-Z]*f/.test(w)) ? FORCE_ADD : undefined;
  }

  if (name === "checkout" || name === "switch") noteSwitch(words, dir, switched);

  if ((name !== "commit" && name !== "push") || words.includes("--dry-run")) return undefined;

  const push = name === "push" ? readPush(words) : undefined;

  if (push && forces(push)) return FORCE_PUSH;

  // A repo with no commit yet has no branch to work on but its first.
  if (!hasRef(dir, "HEAD")) return undefined;

  const base = localBase(dir);

  if (base === undefined) return undefined;

  if (push) return pushesBase(push, base, dir, switched) ? pushToBase(base) : undefined;

  return branchOf(dir, switched) === base ? commitOnBase(base) : undefined;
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
  const switched: Switched = new Map();

  /** The folder a `cd` or `-C` names, with the home it may start with. */
  const folder = (dir = ".") =>
    resolve(
      cwd,
      dir.replace(/^~(?=\/|$)/, () => process.env.HOME || homedir()),
    );

  for (const program of programCalls(command)) {
    const [name = "", ...words] = program.words;

    if ((name === "gh" || name.endsWith("/gh")) && mergesPull(words) && configured(folder(program.cd))) return MERGE;

    const sub = gitSubcommand(program);

    if (!sub || sub.elsewhere || !GUARDED.has(sub.name)) continue;

    const dir = folder(sub.dir);
    const problem = configured(dir) ? subcommandProblem(sub, dir, switched) : undefined;

    if (problem) return problem;
  }

  return undefined;
}
