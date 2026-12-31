import { checkoutFor } from "./sessions.ts";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { git } from "./git.ts";
import { repoIdentity } from "./identity.ts";
import { checkOutbound, ScanError } from "./outbound.ts";
import { act, done, LthError, type Result } from "./output.ts";
import { quoted } from "./publish.ts";
import { settingsDir } from "./settings.ts";
import { approvedWiki, type PushGate, wikiGate } from "./vault-push.ts";
import { appendEvent, moveTask, readState, refuseHandedOver, taskDir, taskFiles, taskOfBranch, type TaskState } from "./task.ts";

/** The task of the branch checked out, with its folder; one handed over is refused unless `handed` allows it. */
export function currentTask(cwd: string, issue?: string, handed = false): { dir: string; task: TaskState } {
  const { id } = repoIdentity(cwd);
  const branch = git(cwd, "symbolic-ref", "--quiet", "--short", "HEAD").out;
  const name = issue ?? (branch ? taskOfBranch(id, branch) : undefined);

  if (!name) throw new LthError(`no task has the branch ${branch || "(detached)"}`, "start one with lth work start <issue>", 3);

  const dir = taskDir(id, name);
  const task = readState(dir);

  if (!task) throw new LthError(`no task for ${name}`, `start it with lth work start ${name}`, 3);

  if (!handed) refuseHandedOver(task);

  return { dir, task };
}

/** Moves a task forward through the states between, so each move is the checked one. */
export function advance(dir: string, task: TaskState, path: TaskState["state"][]): TaskState {
  let current = task;

  for (const to of path.slice(path.indexOf(current.state) + 1)) current = moveTask(dir, to);

  return current;
}

/** The moves that bring a task back to built, in order, as the state machine allows them. */
export function toBuilt(task: TaskState): string {
  const path: Record<string, string[]> = {
    new: ["aligned", "building", "built"],
    aligned: ["building", "built"],
    building: ["built"],
    in_review: ["building", "built"],
  };
  const moves = path[task.state];

  if (!moves) return `a task that is ${task.state} cannot go back to built`;

  return `finish it, then ${moves.map((m) => `lth work move ${task.issue} ${m}`).join(", then ")}`;
}

/**
 * How far the branch is behind its base on the remote, from a fresh fetch when it can be made, else from
 * the last one; null when the base has no remote copy at all.
 */
function behindBase(cwd: string, base: string): number | null {
  git(cwd, "fetch", "--quiet", "origin", base);

  const count = git(cwd, "rev-list", "--count", `HEAD..refs/remotes/origin/${base}`);

  return count.ok ? Number(count.out) : null;
}

/**
 * `lth work push [--force] [--approve <hash>]`: the task's branch, checked by the outbound scanner first (lathe runs git
 * itself, so no hook sees it). A rewrite goes only with `--force`, as a lease that must include the
 * remote tip. A branch behind its base is reported, not refused. The texts of a wiki kept in a
 * repo others may read are shown first, and go only with the hash the user approved (ADR 0046).
 */
export function pushTask(cwd: string, home: string, force: boolean, issue?: string, gate: PushGate = {}): Result {
  const { dir, task } = currentTask(cwd, issue);

  // From the orchestrating session, the task's own worktree, once its report is for its HEAD (ADR 0017).
  cwd = checkoutFor(cwd, dir, task);

  if (!["built", "delivering", "in_review"].includes(task.state)) {
    return act(`the task is ${task.state}: only a built task is pushed`, toBuilt(task));
  }

  const again = `lth work push ${quoted(task.issue)}`;
  const tip = git(cwd, "rev-parse", "--verify", `refs/heads/${task.branch}`).out;
  const { refused, warning, unscanned } = scanPush(dir, task, cwd, home, again);

  if (refused) return refused;

  const wiki = wikiGate(cwd, task, tip, approvedWiki(eventsOf(dir)), force, gate, { warning, unscanned });

  if (wiki.stop) return wiki.stop;

  const failed = sendBranch(cwd, task, tip, force, again);

  if (failed) return failed;

  const moved = task.state === "built" ? moveTask(dir, "delivering") : task;
  const behind = behindBase(cwd, task.base);

  const sha = git(cwd, "rev-parse", task.branch).out;
  const answered = answeredRed(dir, sha);

  appendEvent(dir, {
    event: "pushed",
    branch: task.branch,
    sha,
    force,
    behind,
    ...(wiki.ids.length > 0 ? { wiki: wiki.ids } : {}),
    ...(answered ? { attempt: attemptsOf(dir) + 1, answers: answered } : {}),
  });

  return done({
    task: moved,
    branch: task.branch,
    force,
    behind,
    ...(behind ? { note: `${task.branch} is ${behind} commit(s) behind ${task.base}: rebase on it before the pull request merges` } : {}),
    ...(warning ? { warning } : {}),
  });
}

/**
 * What a push of the task's branch would publish, through the scanner; `again` is the command that pushes it. `unscanned`
 * says why the scanner did not run, if it did not: what is said of it depends on whether the push then goes.
 */
export function scanPush(
  dir: string,
  task: TaskState,
  cwd: string,
  home: string,
  again: string,
): { refused?: Result; warning?: string; unscanned?: string } {
  // The scanner needs the user's lists: a push is refused, not left unchecked, while they cannot be brought over.
  settingsDir();

  let warning: string | undefined;
  let unscanned: string | undefined;

  try {
    // Unquoted when it needs no quotes: only a plain push is read from its branch alone.
    const branch = /^[\w./-]+$/.test(task.branch) ? task.branch : quoted(task.branch);
    const results = checkOutbound(`git push origin ${branch}`, cwd, home);
    const findings = results.flatMap((r) => r.findings);

    if (results.some((r) => r.truncated)) {
      warning = "WARNING: the outbound scanner checked only the newest unpushed commits of this push; the rest went unchecked.";
      appendEvent(dir, { event: "scanner-partial", action: "push" });
    }

    if (findings.length > 0) {
      const list = findings.map((f) => `${f.kind} in ${f.where}`).join("; ");

      return {
        refused: act(
          `This push would publish ${list}`,
          `Recover: take it out (amend or rewrite the commit), then ${again} again; if it is meant to be published, add the exact text as a line of ~/.config/lathe/scanner/allow.`,
        ),
      };
    }
  } catch (e) {
    const why = e instanceof ScanError || e instanceof Error ? e.message : String(e);

    unscanned = `WARNING: the outbound scanner failed (${why});`;
    warning = `${unscanned} this push went ahead unchecked.`;
    appendEvent(dir, { event: "scanner-failed", action: "push", error: why });
  }

  return { warning, unscanned };
}

/** Pushes the task's branch, once `tip` was scanned and shown: nothing when it went, or the refusal the user's next step answers. */
export function sendBranch(cwd: string, task: TaskState, tip: string, force: boolean, again: string): Result | undefined {
  // A commit added meanwhile, by the task's own session say, was neither scanned nor shown.
  if (git(cwd, "rev-parse", "--verify", `refs/heads/${task.branch}`).out !== tip)
    return act(`${task.branch} changed while it was checked, so nothing was pushed`, `${again} again`);

  const args = [
    "push",
    "--quiet",
    "--set-upstream",
    ...(force ? ["--force-with-lease", "--force-if-includes"] : []),
    "origin",
    task.branch,
  ];
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });

  if (r.status !== 0) {
    const first =
      (r.stderr || "")
        .trim()
        .split("\n")
        .find((l) => /rejected|error|fatal/.test(l)) ?? r.stderr.trim();

    // A rewrite or a stale lease; a server hook or rule refusing the push (`remote rejected`) is not one.
    if (/non-fast-forward|fetch first|stale info/.test(r.stderr) && !/remote rejected/.test(r.stderr)) {
      return act(
        `the push was refused: ${first}`,
        force
          ? "the remote has commits this branch never saw: fetch, look at them, and rebase on them before pushing again"
          : `the branch was rewritten or is behind its remote: after a rebase, ${again} --force`,
      );
    }

    throw new LthError(`git push failed: ${first}`, `fix what git says, then ${again} again`);
  }

  return undefined;
}

/** How many pushes answering a red CI the deliver loop takes before the task goes to the user. */
export const CI_ATTEMPTS = 3;

/** The causes of a red CI a push answers as an attempt: a rebase onto the base, or a fix of the change. */
export const ATTEMPTED = ["stale-base", "unknown"];

/** The task's event log, oldest first; empty when there is none yet. */
export function eventsOf(dir: string): Record<string, unknown>[] {
  try {
    return readFileSync(taskFiles(dir).events, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  } catch {
    return [];
  }
}

/**
 * The cause of the red a push of `sha` answers, when it is an attempt: the commit pushed before it settled
 * red for a stale base or for the change itself. Pushing the same commit again answers nothing.
 */
function answeredRed(dir: string, sha: string): string | undefined {
  const events = eventsOf(dir);
  const before = events.filter((e) => e.event === "pushed" && typeof e.sha === "string" && e.sha !== sha).at(-1);

  if (!before || events.some((e) => e.event === "pushed" && e.sha === sha)) return undefined;

  const cause = causeOf(events, String(before.sha));

  return cause && ATTEMPTED.includes(cause) ? cause : undefined;
}

/**
 * The cause a commit's red CI had when lth pr checks last read it (its first settling, or a later read that
 * changed it); none once it turned green after that, on a rerun.
 */
export function causeOf(events: Record<string, unknown>[], sha: string): string | undefined {
  const read = events.filter((e) => e.sha === sha && (e.event === "ci" || e.event === "ci-cause")).at(-1);

  return read?.state !== "green" && typeof read?.cause === "string" ? read.cause : undefined;
}

/** The attempts of the current CI loop: the last one recorded since CI was last green. */
export function attemptsOf(dir: string): number {
  let attempts = 0;

  for (const e of eventsOf(dir)) {
    if (e.event === "ci" && e.state === "green") attempts = 0;

    if (e.event === "pushed" && typeof e.attempt === "number") attempts = e.attempt;
  }

  return attempts;
}
