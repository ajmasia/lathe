import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, normalize, relative } from "node:path";
import type { AgentAdapter, JudgeRun } from "./agent/adapter.ts";
import { getValue, readRepoConfig } from "./config.ts";
import type { RawIssue, Tracker } from "./contract.ts";
import { git, gitRaw } from "./git.ts";
import { repoIdentity } from "./identity.ts";
import { flatten, visible } from "./others.ts";
import { act, LthError, type Result } from "./output.ts";
import { changedSince, countsAs, isAgreement } from "./accepted.ts";
import { type Accepted, criteriaOf, readState, refuseHandedOver, taskDir, type TaskState } from "./task.ts";

/**
 * What the judge (ADR 0012) and the reviewer (ADR 0013) share: a clean-context subagent started
 * through the agent adapter in the task's checkout, the spec it gets, the quotes lth checks, and the
 * check that it changed nothing in the checkout.
 */

/** The most of the diff a subagent gets inline; past it, the list of files, which it reads itself. */
export const DIFF_MAX = 200_000;

/** How long a subagent may take unless the repo's config says otherwise. */
const DEFAULT_TIMEOUT_S = 600;

export const config = (cwd: string, key: string): unknown => getValue(readRepoConfig(repoIdentity(cwd).id), key);

/** What a task is built and checked against. */
export interface Spec {
  criteria: string[];
  agreement: string;
  byOthers: boolean;
  /** What the user accepted that reads otherwise now: nothing goes on until they accept it again (ADR 0047). */
  changed: Accepted[];
}

/**
 * The issue's criteria, numbered, and the agreement: the user's own comments headed so, and those by others the user
 * accepted for this task, while they read as accepted (ADR 0047).
 */
export function specOf(issue: RawIssue, viewer: string, accepted: Accepted[] = []): Spec {
  const mine = (author: string) => author.toLowerCase() === viewer.toLowerCase();
  // Another's words count as the user read them, without the characters that hide text from people.
  const read = (author: string, body: string) => (mine(author) ? body : visible(body));
  const agreements = issue.comments
    .filter((c) => isAgreement(c) && (mine(c.author) || countsAs(accepted, "agreement", c)))
    .map((c) => ({ body: read(c.author, c.body) }));
  const agreement = agreements.map((c) => c.body.trim()).join("\n\n");
  const byOthers = !mine(issue.author);
  // The criteria as last agreed: the user's latest agreement comment with a "## Criteria" section wins (#113). Without
  // one, the issue's own; an issue someone else wrote is data (ADR 0003), so it has none until the user restates or
  // accepts them.
  const agreed = [...agreements].reverse().find((c) => criteriaOf(c.body).length > 0)?.body;
  const source = agreed ?? (byOthers && !countsAs(accepted, "issue", issue) ? "" : read(issue.author, issue.body));
  const criteria = criteriaOf(source).map((l) => l.replace(/^- \[ \] /, ""));

  return { criteria, agreement, byOthers, changed: changedSince(accepted, issue, agreed === undefined) };
}

/** The task's spec as its tracker has it now, with what the user accepted for it. */
export const specFor = (tracker: Tracker, dir: string, issue: string): Spec =>
  specOf(tracker.fetchIssue(issue), tracker.viewer(), readState(dir)?.accepted);

/** Refuses to go on from an agreement or a handover edited after the user accepted it. */
export function refuseChanged(spec: Spec, issue: string): Spec {
  if (spec.changed.length === 0) return spec;

  throw new LthError(
    `edited since the user accepted it: ${spec.changed.map((c) => `the ${c.kind === "issue" ? "issue's criteria" : c.kind} by ${flatten(c.author, 60)} (${c.id})`).join(", ")}`,
    `show the user the text as it is now, to accept it again: lth work accept ${issue}; or stop counting it, on their word: lth work accept ${issue} <id> --reject`,
    3,
  );
}

/** Why a spec cannot be judged, or undefined; one edited since it was accepted is refused. */
export function specProblem(spec: Spec, issue: string): Result | undefined {
  refuseChanged(spec, issue);

  if (spec.criteria.length > 0) return undefined;

  return spec.byOthers
    ? act(
        `issue ${issue} was written by someone else, and the user has not restated its criteria`,
        `ask the user to confirm them: they go under a ## Criteria section of the user's own Agreement comment; or the user accepts them as they are: lth work accept ${issue}`,
      )
    : act(`issue ${issue} has no criteria`, "add a ## Criteria section with - [ ] lines to the issue");
}

/** The hash of an issue's criteria and agreement as they are now. */
export const specHash = (tracker: Tracker, dir: string, issue: string) => hashOf(refuseChanged(specFor(tracker, dir, issue), issue));

export const hashOf = (spec: { criteria: string[]; agreement: string }) =>
  createHash("sha256")
    .update(JSON.stringify({ criteria: spec.criteria, agreement: spec.agreement }))
    .digest("hex")
    .slice(0, 16);

export function taskOf(cwd: string, issue: string): { dir: string; task: TaskState } {
  const dir = taskDir(repoIdentity(cwd).id, issue);
  const task = readState(dir);

  if (!task) throw new LthError(`no task for ${issue}`, `start it with lth work start ${issue}`, 3);

  // The tests, the review and the judge all come through here.
  refuseHandedOver(task);

  return { dir, task };
}

/** A path as the repo names it: one the agent's tools gave as absolute, inside this checkout, is the same file. */
export function repoPath(cwd: string, path: string): string | undefined {
  // One spelling per file: ./a.txt and src/../a.txt are a.txt.
  const inside = normalize(isAbsolute(path) ? relative(cwd, path) : path);

  return inside.startsWith("..") || isAbsolute(inside) ? undefined : inside;
}

export const squash = (s: string) => s.replace(/\s+/g, " ").trim();

/** The commands of a `;` or `&&` chain, split outside quotes: `a; b && c` is a, b and c. */
export function chainOf(command: string): string[] {
  const parts: string[] = [];
  let quote: string | undefined;
  let part = "";

  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;

    // An escaped character is taken as it is: \; or \" ends nothing.
    if (ch === "\\" && quote !== "'") {
      part += ch + (command[++i] ?? "");
      continue;
    }

    if (quote) {
      if (ch === quote) quote = undefined;
    } else if (ch === "'" || ch === '"') quote = ch;
    else if (ch === ";" || ch === "\n" || (ch === "&" && command[i + 1] === "&")) {
      if (ch === "&") i++;

      parts.push(part);
      part = "";
      continue;
    }

    part += ch;
  }

  return [...parts, part].map(squash).filter((p) => p !== "");
}

/**
 * Whether a command run starts with the quoted one, word for word, or one of its `;` or `&&` chain does:
 * `npm test 2>&1 | tail -15` runs `npm test`, and so does `git status; npm test`. With `chain` false, only the
 * start of the whole command counts: a command later in a chain may not have run (`cd x && npm test`).
 */
export function startsWithCommand(ran: string, quoted: string, chain = true): boolean {
  const q = squash(quoted);

  return q !== "" && [squash(ran), ...(chain ? chainOf(ran) : [])].some((r) => r === q || r.startsWith(`${q} `));
}

/** Why a quote does not hold, or undefined when it does: the text at that line of HEAD, or in a command's real output. */
export function quoteProblem(quote: unknown, cwd: string, run: JudgeRun): string | undefined {
  if (quote === null || typeof quote !== "object") return "no quote";

  const q = quote as Record<string, unknown>;

  if (typeof q.path === "string" && typeof q.text === "string" && Number.isInteger(q.line)) {
    if ((q.line as number) < 1) return `line ${q.line} is not a line`;

    const path = repoPath(cwd, q.path);

    if (path === undefined) return `${q.path} is outside the repo`;

    const shown = git(cwd, "show", `HEAD:${path}`);

    if (!shown.ok) return `${q.path} is not in the judged commit`;

    const lines = shown.out.split("\n");
    const at = (q.line as number) - 1;
    const wanted = squash(q.text);
    // The quote may run over a few lines from the one it names.
    // An agent counting lines may be a few off: a few lines either side still hold the quote.
    const near = squash(lines.slice(Math.max(0, at - 3), at + q.text.split("\n").length + 3).join("\n"));

    if (wanted !== "" && near.includes(wanted)) return undefined;

    return flatHolds(lines, at, q.text) ? undefined : `${q.path}:${q.line} does not hold that text`;
  }

  if (typeof q.command === "string" && typeof q.output === "string") {
    const wanted = squash(q.output);
    const ran = run.commands.filter((c) => !c.refused && startsWithCommand(c.command, q.command as string));

    if (ran.length === 0) return `it did not run ${q.command}`;

    return wanted !== "" && ran.some((c) => squash(c.output).includes(wanted)) ? undefined : `${q.command} did not print that`;
  }

  return "the quote has neither a path and line nor a command and output";
}

/**
 * Whether the file holds the quote once every blank is taken away from both, as a reviewer may flatten a call over
 * many lines into one: it must start within a few lines of the one it names, and may run to the file's end (#194).
 */
function flatHolds(lines: string[], at: number, text: string): boolean {
  const bare = (t: string) => t.replace(/\s+/g, "");
  const wanted = bare(text);

  if (wanted === "") return false;

  const from = Math.max(0, at - 3);
  const start = bare(lines.slice(from, at + 4).join(""));
  const whole = bare(lines.slice(from).join(""));
  const found = whole.indexOf(wanted);

  return found >= 0 && found < start.length;
}

/** The ref a task's base is read from: the remote's branch, or the local one when there is none; undefined when neither is here. */
export function baseRef(cwd: string, base: string): string | undefined {
  return [`origin/${base}`, base].find((b) => git(cwd, "rev-parse", "--verify", "--quiet", b).ok);
}

/**
 * The diff of the task's branch against where it started, or its file list when it is too large; from `commit`
 * when given (the forge's base commit, by its full id), else from the local `base`.
 */
export function diffOf(cwd: string, base: string, commit?: string): string {
  const from = commit ?? baseRef(cwd, base);

  if (!from) throw new LthError(`the base ${base} is not here`, "fetch it, then run it again");

  const start = git(cwd, "merge-base", "HEAD", from);

  // Where the change starts, or no diff at all: never one from the wrong place (#180).
  if (!start.ok)
    throw new LthError(
      `git could not say where the change starts from ${from}: ${start.err || "no merge base"}`,
      "fetch the base, then run it again",
      3,
    );

  const point = start.out;
  // Every line as committed: no attribute, text conversion, external driver or submodule setting in the checkout
  // hides any (S12-1, S14-1).
  const plain = ["--no-ext-diff", "--no-textconv", "--text", "--no-color", "--ignore-submodules=none", "-M"];
  const given = git(cwd, "diff", ...plain, `${point}..HEAD`);

  // A diff git could not give never reaches a reviewer as an empty one (#180).
  if (!given.ok)
    throw new LthError(
      `git could not give the change's diff: ${given.err || "no reason given"}`,
      "run it again; if it fails again, look at the checkout with git diff",
      3,
    );

  const diff = given.out;

  if (diff.length <= DIFF_MAX) return diff;

  return `The diff is too large to include; the files it changes (read them yourself):\n${git(cwd, "diff", ...plain, "--name-only", `${point}..HEAD`).out}`;
}

/** Runs the subagent in a process group of its own and stops the group after it. */
const GROUP_RUN = join(import.meta.dirname, "group-run.ts");

/** How long the subagent may take: `<what>.timeout` in seconds, or LTH_<WHAT>_TIMEOUT_MS for tests. */
function timeoutOf(cwd: string, env: NodeJS.ProcessEnv, what: string): number {
  const override = Number(env[`LTH_${what.toUpperCase()}_TIMEOUT_MS`]);

  if (override > 0) return override;

  const raw = config(cwd, `${what}.timeout`);
  const seconds = typeof raw === "number" || (typeof raw === "string" && /^[1-9]\d*$/.test(raw)) ? Number(raw) : DEFAULT_TIMEOUT_S;

  return seconds * 1000;
}

/** Starts a subagent through the adapter in `cwd` (`what` names its config: judge, review) and returns what it left; throws with a short reason. */
function runSubagent(
  adapter: AgentAdapter,
  cwd: string,
  spec: { what: string; system: string; input: string; tests: string[] },
  env: NodeJS.ProcessEnv,
): JudgeRun {
  const model = config(cwd, `${spec.what}.model`);
  const [command, ...args] = adapter.judgeCommand({
    system: spec.system,
    tests: spec.tests,
    model: typeof model === "string" && model ? model : undefined,
  });
  const limit = timeoutOf(cwd, env, spec.what);
  // In a process group of its own, stopped whole when it exits or runs out of time (#42): nothing it
  // left running can write after the checkout is compared. The helper's own limit is only a backstop.
  const r = spawnSync(process.execPath, [GROUP_RUN, String(limit), command!, ...args], {
    cwd,
    env,
    input: spec.input,
    encoding: "utf8",
    timeout: limit + 5000,
    maxBuffer: 128 * 1024 * 1024,
  });

  if ((r.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT")
    throw new Error(`it did not finish in time (${spec.what}.timeout)`);

  if (r.error) throw new Error(`it did not answer (${r.error.message})`);

  let ran: { status?: number | null; stdout?: string; timedOut?: boolean; error?: string };

  try {
    ran = JSON.parse(r.stdout) as typeof ran;
  } catch {
    throw new Error(`it did not answer (the process group runner exited with ${r.status})`);
  }

  if (ran.error === "ENOENT") throw new Error(`${command} is not on PATH`);

  if (ran.error !== undefined) throw new Error(`it did not start (${ran.error})`);

  if (ran.timedOut) throw new Error(`it did not finish in time (${spec.what}.timeout)`);

  if (ran.status !== 0) throw new Error(`it exited with ${ran.status}`);

  return adapter.judgeRun(ran.stdout ?? "");
}

const hashFile = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");

/** A folder's files and their contents as one hash, its own .git left out. */
function hashFolder(dir: string): string {
  const all = createHash("sha256");

  const walk = (at: string): void => {
    for (const entry of readdirSync(at, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name === ".git") continue;

      const path = join(at, entry.name);

      all.update(path);

      if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) all.update(hashFile(path));
    }
  };

  walk(dir);

  return all.digest("hex");
}

/** Each entry git lists in the checkout (changed, untracked, ignored), with its kind and, for a file, a hash of its content. */
function filesOf(checkout: string): Map<string, { kind: string; hash?: string }> {
  const out = new Map<string, { kind: string; hash?: string }>();
  // Run outside the sandbox right after the judge: no fsmonitor command and no submodule config of its making runs.
  const listed = gitRaw(
    checkout,
    "-c",
    "core.fsmonitor=false",
    "status",
    "--porcelain",
    "-z",
    "--ignore-submodules=all",
    "--untracked-files=all",
    "--ignored=matching",
  ).out;

  for (const entry of listed.split("\0").filter(Boolean)) {
    const kind = entry.slice(0, 2);
    const path = entry.slice(3);
    let hash: string | undefined;

    try {
      // A folder ignored as a whole (node_modules/) comes as one entry, ending in a slash, and is not
      // hashed; an untracked folder that comes whole (a repository of its own) is, file by file.
      if (!path.endsWith("/")) hash = hashFile(join(checkout, path));
      else if (kind === "??") hash = hashFolder(join(checkout, path));
    } catch {
      hash = "unreadable";
    }

    out.set(path, { kind, ...(hash ? { hash } : {}) });
  }

  return out;
}

/**
 * What the judge changed in the checkout: the commit, a tracked or untracked file, or the content of an
 * ignored file that was there before. New ignored entries (a test run's caches) are not a change: they
 * come back in `newIgnored`, for the user to see.
 */
function changedBy(
  checkout: string,
  head: string,
  before: ReturnType<typeof filesOf>,
  scratch: (path: string) => boolean = () => false,
): { changed?: string; newIgnored: string[] } {
  const now = git(checkout, "rev-parse", "HEAD").out;

  if (now !== head) return { changed: `HEAD moved from ${head.slice(0, 7)} to ${now.slice(0, 7)}`, newIgnored: [] };

  const after = filesOf(checkout);
  const changed: string[] = [];
  const newIgnored: string[] = [];

  for (const [path, entry] of after) {
    const was = before.get(path);

    if (scratch(path)) continue;

    if (!was && entry.kind === "!!") newIgnored.push(path);
    else if (!was || was.kind !== entry.kind || was.hash !== entry.hash) changed.push(path);
  }

  for (const path of before.keys()) if (!after.has(path) && !scratch(path)) changed.push(path);

  return { ...(changed.length > 0 ? { changed: `files: ${changed.join(", ")}` } : {}), newIgnored };
}

/**
 * Where the watched runs in a checkout mark themselves, outside the repo (ADR 0002): one file per process, in a folder
 * per user. The uid is the process's own, not read from the user database, which may have no entry for it (#191).
 */
export const runsDir = (checkout: string) =>
  join(
    tmpdir(),
    `lth-runs-${process.getuid?.() ?? "user"}`,
    createHash("sha256").update(realpathSync(checkout)).digest("hex").slice(0, 16),
  );

/** Marks a watched run in the checkout as live; the mark's path, to remove once it ends. */
function markRun(checkout: string): string | undefined {
  // A folder per user (C1-6, S1-3); one that cannot be worked out or made only leaves this run unmarked: never a crash.
  try {
    const mark = join(runsDir(checkout), `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`);

    mkdirSync(runsDir(checkout), { recursive: true, mode: 0o700 });
    writeFileSync(mark, String(process.pid), { mode: 0o600 });

    return mark;
  } catch {
    return undefined;
  }
}

/** Whether another process's watched run is live in the checkout now: another lens, run at once. */
function othersRunning(checkout: string): boolean {
  let names: string[];

  try {
    names = readdirSync(runsDir(checkout));
  } catch {
    return false;
  }

  return names.some((name) => {
    const pid = Number(name.split("-")[0]);

    if (!(pid > 0) || pid === process.pid) return false;

    try {
      process.kill(pid, 0);

      return true;
    } catch {
      return false;
    }
  });
}

/**
 * Whether a path is the agent sandbox's scratch, which is no change: under `<leftover>/<scratch>/`, or an agent's
 * folder listed whole that held nothing but scratch when the run started. One that was there and is gone, another
 * run's clean-up, never is; one that appeared is only when another run was live in the checkout as this one started or
 * ended, since this run's own scratch left behind (a folder it could not remove) is still a change (C2-5, #191).
 */
function scratchOf(
  adapter: AgentAdapter,
  before: ReturnType<typeof filesOf>,
  wholeScratch: Set<string>,
  others: boolean,
): (path: string) => boolean {
  // At any depth, as the sandbox writes it and the clean-up removes it (in a folder below the top too).
  const inside = adapter.runLeftovers.flatMap((l) => adapter.runScratch.map((s) => `${l}/${s}/`));
  const under = (path: string) => inside.some((p) => path === p || path.startsWith(p) || path.includes(`/${p}`));

  return (path) => (before.has(path) || others) && (under(path) || wholeScratch.has(path));
}

/**
 * The agent folders git lists whole (ignored) that hold nothing but the sandbox's scratch, read when the run starts:
 * once another run removed one, its content can no longer be read (S1-1).
 */
function scratchFolders(checkout: string, adapter: AgentAdapter, before: ReturnType<typeof filesOf>): Set<string> {
  return new Set(
    [...before.keys()].filter((path) => {
      if (!adapter.runLeftovers.some((l) => path === `${l}/` || path.endsWith(`/${l}/`))) return false;

      try {
        return plantedIn(join(checkout, path), adapter.runScratch).length === 0;
      } catch {
        return false;
      }
    }),
  );
}

/** Where the task's branch is checked out: its worktree, or this checkout. */
export function checkoutOf(cwd: string, task: TaskState, command: string): string {
  const dir = task.worktree && existsSync(task.worktree) ? task.worktree : cwd;
  const branch = git(dir, "symbolic-ref", "--quiet", "--short", "HEAD").out;

  if (branch !== task.branch)
    throw new LthError(`${task.branch} is not checked out here`, `switch to it, or run ${command} from its worktree`, 3);

  if (git(dir, "status", "--porcelain", "--untracked-files=no").out !== "") {
    throw new LthError("the branch has uncommitted changes", `${command} looks at a commit: commit them first`, 3);
  }

  // git lists paths from the top of the work tree: the judge runs there, and lth reads files from there.
  return git(dir, "rev-parse", "--show-toplevel").out;
}

/** What a watched run left: the subagent's run, or why it failed, and what it changed in the checkout. */
export interface Watched {
  run: JudgeRun;
  failed?: unknown;
  changed?: string;
  newIgnored: string[];
  /** What the agent's own run left in the checkout and lth removed (the adapter's `runLeftovers`). */
  removed: string[];
}

/** Whether a path does not exist at all; one that cannot be read, for a permission say, is not missing. */
function missing(path: string): boolean {
  try {
    lstatSync(path);

    return false;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT";
  }
}

/** Whether a path exists, a dangling link included. */
function present(path: string): boolean {
  try {
    lstatSync(path);

    return true;
  } catch {
    return false;
  }
}

/**
 * Removes the agent's own folders (`leftovers`, at any depth: its sandbox writes one where a command
 * runs) that the run created: a path git lists now and did not before, under a folder of that name
 * that held nothing git listed or tracked before. A link is removed itself, never what it points to.
 * One that cannot be removed stays, and the comparison after reports it. What a removed folder held
 * besides the sandbox's `scratch` is returned as `wrote`: the run wrote it, whatever happens to it. With another run
 * `overlapping` in the checkout, a folder already gone was its clean-up, not a write.
 */
export function removeLeftovers(
  checkout: string,
  leftovers: string[],
  before: ReturnType<typeof filesOf>,
  topBefore: Set<string>,
  after: ReturnType<typeof filesOf> = filesOf(checkout),
  scratch: string[] = [],
  overlapping = false,
): { removed: string[]; wrote: string[] } {
  const removed: string[] = [];
  const wrote: string[] = [];
  const tried = new Set<string>();
  const listed = [...before.keys()];
  const existed = (folder: string) =>
    topBefore.has(folder) ||
    listed.some((p) => p === `${folder}/` || p.startsWith(`${folder}/`)) ||
    git(checkout, "ls-files", "--", folder).out !== "";

  const root = realpathSync(checkout);

  for (const path of after.keys()) {
    if (before.has(path)) continue;

    const parts = path.replace(/\/$/, "").split("/");
    const at = parts.findIndex((part) => leftovers.includes(part));

    if (at < 0) continue;

    const folder = parts.slice(0, at + 1).join("/");

    // Each folder once: one that failed part way would be walked again for every path under it.
    if (tried.has(folder) || existed(folder)) continue;

    tried.add(folder);

    try {
      const full = join(checkout, folder);
      const parent = dirname(folder);

      // A folder above it that became a link since the listing would take the removal outside the checkout.
      if (realpathSync(join(checkout, parent)) !== join(root, parent)) continue;

      const stat = lstatSync(full);

      // Read on disk before it goes: git may list the folder whole (ignored, or a repository of its own).
      wrote.push(...(stat.isDirectory() ? plantedIn(full, scratch).map((p) => `${folder}/${p}`) : [folder]));

      if (stat.isSymbolicLink()) unlinkSync(full);
      else rmSync(full, { recursive: true, force: true });

      removed.push(folder);
    } catch {
      // Already gone: another run live in the checkout removed it first, and nothing of it is left to write (#191).
      // Only with another run live, only under a name lth could decode, and only a folder that does not exist: one
      // that cannot be read, for a permission, is still a write (S2-1, S3-1).
      if (overlapping && !folder.includes("\uFFFD") && missing(join(checkout, folder))) continue;

      // Left in place, and a write: git may list it whole as ignored, where the comparison would not see it.
      const whole = after.has(`${folder}/`) || after.has(folder);

      if (whole && !wrote.some((w) => w === folder || w.startsWith(`${folder}/`))) wrote.push(folder);
    }
  }

  return { removed, wrote };
}

/**
 * Every file or link in an agent's folder outside its sandbox's `scratch`, as paths inside it: the
 * sandbox only ever writes its scratch there, so the rest is the run's own writing (#95).
 */
function plantedIn(folder: string, scratch: string[]): string[] {
  const found: string[] = [];

  const walk = (rel: string) => {
    for (const entry of readdirSync(join(folder, rel), { withFileTypes: true })) {
      const path = rel === "" ? entry.name : `${rel}/${entry.name}`;

      if (rel === "" && scratch.includes(entry.name)) continue;

      if (entry.isDirectory()) walk(path);
      else found.push(path);
    }
  };

  walk("");

  return found;
}

/**
 * Runs a subagent in the checkout and compares the checkout before and after, whether it answered or
 * not: a subagent that wrote and then failed must not leave its writes to be committed.
 */
export function watchedRun(
  adapter: AgentAdapter,
  checkout: string,
  head: string,
  spec: { what: string; system: string; input: string; tests: string[] },
  env: NodeJS.ProcessEnv,
): Watched {
  const before = filesOf(checkout);
  const there = new Set(adapter.runLeftovers.filter((name) => present(join(checkout, name))));
  const marked = markRun(checkout);
  // Another run live when this one starts: one that ends before this one compares still overlapped it (#191).
  const overlapped = othersRunning(checkout);
  const wholeScratch = scratchFolders(checkout, adapter, before);
  let run: JudgeRun = { answer: "", commands: [] };
  let failed: unknown;

  try {
    run = runSubagent(adapter, checkout, spec, env);
  } catch (e) {
    failed = e;
  }

  // Its own scratch goes first (#49): what is left after it is what the checkout compares.
  const overlapping = overlapped || othersRunning(checkout);
  const { removed, wrote } = removeLeftovers(checkout, adapter.runLeftovers, before, there, undefined, adapter.runScratch, overlapping);
  // The sandbox's scratch is never a change: another lens running at once in this checkout writes and removes its
  // own there (#180, C2-5); what an agent plants outside it is still a write.
  const compared = changedBy(checkout, head, before, scratchOf(adapter, before, wholeScratch, overlapping || othersRunning(checkout)));

  if (marked) rmSync(marked, { force: true });

  const { newIgnored } = compared;
  // A file planted in the agent's own folder is a write even though the folder is gone now (#95).
  // What the comparison already names (a leftover it could not remove) is not named twice.
  const named = new Set(compared.changed?.startsWith("files: ") ? compared.changed.slice(7).split(", ") : []);
  const extra = [...new Set(wrote)].filter((path) => !named.has(path));
  const changed = extra.length > 0 ? [compared.changed, `files: ${extra.join(", ")}`].filter(Boolean).join("; ") : compared.changed;

  return { run, ...(failed !== undefined ? { failed } : {}), ...(changed ? { changed } : {}), newIgnored, removed };
}
