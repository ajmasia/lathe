import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import type { CheckRun, Forge, Tracker } from "./contract.ts";
import { getValue, readRepoConfig } from "./config.ts";
import { git } from "./git.ts";
import { repoIdentity } from "./identity.ts";
import { checkOutbound, ScanError } from "./outbound.ts";
import { act, done, LthError, type Result } from "./output.ts";
import { hashOf, publishComment, quoted, readBody, RECOVER, scan, secondReview } from "./publish.ts";
import type { Ask } from "./subagent.ts";
import { appendEvent, moveTask, readState, taskDir, taskFiles, taskOfBranch, writeState, type TaskState } from "./task.ts";

/** The task of the branch checked out, with its folder. */
function currentTask(cwd: string, issue?: string): { dir: string; task: TaskState } {
  const { id } = repoIdentity(cwd);
  const branch = git(cwd, "symbolic-ref", "--quiet", "--short", "HEAD").out;
  const name = issue ?? (branch ? taskOfBranch(id, branch) : undefined);

  if (!name) throw new LthError(`no task has the branch ${branch || "(detached)"}`, "start one with lth work start <issue>", 3);

  const dir = taskDir(id, name);
  const task = readState(dir);

  if (!task) throw new LthError(`no task for ${name}`, `start it with lth work start ${name}`, 3);

  return { dir, task };
}

/** Moves a task forward through the states between, so each move is the checked one. */
function advance(dir: string, task: TaskState, path: TaskState["state"][]): TaskState {
  let current = task;

  for (const to of path.slice(path.indexOf(current.state) + 1)) current = moveTask(dir, to);

  return current;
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
 * `lth work push [--force]`: the task's branch, checked by the outbound scanner first (lathe runs git
 * itself, so no hook sees it). A rewrite goes only with `--force`, as a lease that must include the
 * remote tip. A branch behind its base is reported, not refused.
 */
export function pushTask(cwd: string, home: string, force: boolean): Result {
  const { dir, task } = currentTask(cwd);

  if (!["built", "delivering", "in_review"].includes(task.state)) {
    return act(`the task is ${task.state}: only a built task is pushed`, `finish it, then lth work move ${task.issue} built`);
  }

  let warning: string | undefined;

  try {
    const findings = checkOutbound(`git push origin ${quoted(task.branch)}`, cwd, home).flatMap((r) => r.findings);

    if (findings.length > 0) {
      const list = findings.map((f) => `${f.kind} in ${f.where}`).join("; ");

      return act(
        `This push would publish ${list}`,
        "Recover: take it out (amend or rewrite the commit), then lth work push again; if it is meant to be published, add the exact text as a line of ~/.config/lth/scanner/allow.",
      );
    }
  } catch (e) {
    const why = e instanceof ScanError || e instanceof Error ? e.message : String(e);

    warning = `WARNING: the outbound scanner failed (${why}); this push went ahead unchecked.`;
    appendEvent(dir, { event: "scanner-failed", action: "push", error: why });
  }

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

    if (/non-fast-forward|fetch first|stale info|rejected/.test(r.stderr)) {
      return act(
        `the push was refused: ${first}`,
        force
          ? "the remote has commits this branch never saw: fetch, look at them, and rebase on them before pushing again"
          : "the branch was rewritten or is behind its remote: after a rebase, lth work push --force",
      );
    }

    throw new LthError(`git push failed: ${first}`, "fix what git says, then lth work push again");
  }

  const moved = task.state === "built" ? moveTask(dir, "delivering") : task;
  const behind = behindBase(cwd, task.base);

  appendEvent(dir, { event: "pushed", branch: task.branch, force, behind });

  return done({
    task: moved,
    branch: task.branch,
    force,
    behind,
    ...(behind ? { note: `${task.branch} is ${behind} commit(s) behind ${task.base}: rebase on it before the pull request merges` } : {}),
    ...(warning ? { warning } : {}),
  });
}

/** ai-rig's pull request shape: a Conventional Commits title and these sections, in its description. */
const TITLE = /^(feat|fix|docs|refactor|perf|test|build|ci|chore|style|revert)(\([a-z0-9][a-z0-9/._-]*\))?!?: \S.{0,99}$/;

const SECTIONS = ["Problem", "Solution", "Testing", "How to revert", "Risk"];

const ATTRIBUTION = /co-authored-by:|generated with \[?claude|🤖 generated/i;

/** What a pull request's title and description miss from the shape, or nothing. */
export function shapeProblems(title: string, body: string, closes: string): string[] {
  const problems: string[] = [];
  const headings = body.split(/\r?\n/).flatMap((l) =>
    /^##\s+/.test(l)
      ? [
          l
            .replace(/^##\s+/, "")
            .trim()
            .toLowerCase(),
        ]
      : [],
  );

  if (!TITLE.test(title)) problems.push("the title is not `type(scope): summary` (Conventional Commits, at most 100 characters)");

  for (const s of SECTIONS) if (!headings.includes(s.toLowerCase())) problems.push(`no \`## ${s}\` section`);

  if (!body.includes(closes)) problems.push(`no \`${closes}\` in the description`);

  if (ATTRIBUTION.test(body)) problems.push("an AI attribution line: lathe's pull requests carry none");

  return problems;
}

/** The pull request a stacked task's description starts with, or an error when the parent has none yet. */
function stackedLine(forge: Forge, cwd: string, base: string): string | undefined {
  const { id } = repoIdentity(cwd);
  const parent = taskOfBranch(id, base);

  if (!parent) return undefined;

  const pr = forge.pullRequest(base);

  if (!pr || pr.state === "closed") {
    throw new LthError(
      `this task is stacked on ${base}, which has no open pull request`,
      `open the pull request of task ${parent} first`,
      3,
    );
  }

  return pr.state === "merged" ? undefined : `Stacked on #${pr.number}: merge it first.`;
}

/**
 * `lth pr create --title <t> --body-file <f> [--draft] [--approve <hash>]`: the task's pull request in
 * ai-rig's shape, against the task's base (a stacked task's parent branch). Without `approve`: the shape,
 * the scanner and the second review, then the exact title, description and branch and their hash, exit
 * 3, nothing opened. With the approved hash: opened as previewed, assigned to the user, and the task
 * moves to in review.
 */
export function createPr(
  forge: Forge,
  tracker: Tracker,
  opts: { title: string; file: string; draft: boolean; approve?: string },
  cwd: string,
  home: string,
  ask: Ask,
): Result {
  const { dir, task } = currentTask(cwd);
  const existing = forge.pullRequest(task.branch);

  if (existing && existing.state === "open") return done({ task, pr: existing, created: false });

  if (!["built", "delivering"].includes(task.state)) {
    return act(`the task is ${task.state}: a pull request opens for a built task`, `finish it, then lth work move ${task.issue} built`);
  }

  const head = git(cwd, "rev-parse", "HEAD").out;
  const remote = git(cwd, "rev-parse", "--verify", "--quiet", `refs/remotes/origin/${task.branch}`).out;

  if (head !== remote) return act(`${task.branch} on the remote is not this commit`, "push it first: lth work push");

  const closes = tracker.name === forge.name ? `Closes #${task.issue}` : task.url;
  const stacked = stackedLine(forge, cwd, task.base);
  const body = (stacked ? `${stacked}\n\n` : "") + readBody(opts.file);
  const problems = shapeProblems(opts.title, body, closes);

  if (problems.length > 0) {
    return act(
      `this pull request does not follow the shape: ${problems.join("; ")}`,
      "fix the title or the description, then preview again",
      {
        problems,
      },
    );
  }

  const text = `${opts.title}\n\n${body}`;
  const findings = [task.branch, opts.title, body].flatMap(
    (t, i) => scan(t, cwd, home, ["the branch name", "the title", "the description"][i]).findings,
  );

  if (findings.length > 0) {
    return act(`This pull request would publish ${findings.map((f) => `${f.kind} in ${f.where}`).join("; ")}`, RECOVER);
  }

  const repo = repoIdentity(cwd).id;
  const hash = hashOf(forge.name, repo, `${task.base}<-${task.branch}${opts.draft ? " draft" : ""}`, text);
  const again = `lth pr create --title ${quoted(opts.title)} --body-file ${quoted(opts.file)}${opts.draft ? " --draft" : ""}`;

  if (opts.approve === undefined) {
    const review = secondReview(forge, text, cwd, ask);
    const preview = {
      forge: forge.name,
      repo,
      head: task.branch,
      base: task.base,
      draft: opts.draft,
      title: opts.title,
      body,
      hash,
      ...(review ? { review } : {}),
      ...(review && !review.ran
        ? { warning: `WARNING: the second review did not run (${review.reason}); nobody but the scanner checked this text.` }
        : {}),
    };

    return act(
      "preview: show this exact title, description and branch (and the second review, if any) to the user, and open it only after their OK",
      `after the user's OK: ${again} --approve ${hash}`,
      preview,
    );
  }

  if (opts.approve !== hash)
    return act("the title, description, branch or base changed since its preview, so nothing was opened", `preview it again: ${again}`);

  if (forge.readOnly) throw new LthError(`${forge.name} is read-only`, "open it through a forge that can write");

  const opened = forge.createPullRequest({
    title: opts.title,
    body,
    head: task.branch,
    base: task.base,
    draft: opts.draft,
    assignee: forge.viewer(),
  });
  const moved = advance(dir, task, ["built", "delivering", "in_review"]);

  writeState(dir, { ...moved, pr: opened.number });
  appendEvent(dir, { event: "pr-opened", hash, number: opened.number, url: opened.url });

  return done({
    task: readState(dir),
    pr: opened,
    created: true,
    ...(opened.assigned ? {} : { warning: `the pull request opened but could not be assigned to ${forge.viewer()}` }),
  });
}

export type CiState = "green" | "failing" | "pending" | "missing" | "none";

/** CI as one typed answer: a required check that has not reported yet keeps it from being green. */
export function ciState(checks: CheckRun[], required: string[]): { state: CiState; missing: string[] } {
  const missing = required.filter((name) => !checks.some((c) => c.name === name));

  if (checks.some((c) => c.state === "failure")) return { state: "failing", missing };

  if (checks.some((c) => c.state === "pending")) return { state: "pending", missing };

  if (missing.length > 0) return { state: "missing", missing };

  return { state: checks.length === 0 ? "none" : "green", missing };
}

const sleep = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** The checks the base requires: from the forge, else `forge.required_checks` in the repo's config. */
function required(forge: Forge, cwd: string, base: string): { names: string[]; from: string } {
  const fromForge = forge.requiredChecks(base);

  if (fromForge) return { names: fromForge, from: "branch protection" };

  const configured = getValue(readRepoConfig(repoIdentity(cwd).id), "forge.required_checks");

  if (typeof configured === "string" && configured.trim() !== "") {
    return {
      names: configured
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
      from: "config",
    };
  }

  return { names: [], from: "none" };
}

/** `lth pr checks [<issue>] [--wait] [--timeout <s>]`: the task's pull request's CI, typed; with `--wait`, until it settles. */
export function prChecks(forge: Forge, cwd: string, opts: { issue?: string; wait: boolean; timeout: number }): Result {
  const { task } = currentTask(cwd, opts.issue);
  const req = required(forge, cwd, task.base);
  const interval = Number(process.env.LTH_POLL_MS) || 30_000;
  const deadline = Date.now() + opts.timeout * 1000;

  for (;;) {
    const pr = forge.pullRequest(task.branch);

    if (!pr) return act(`${task.branch} has no pull request`, "open it with lth pr create");

    const checks = forge.checks(pr.headSha);
    const { state, missing } = ciState(checks, req.names);
    const data = { pr, state, checks, required: req.names, requiredFrom: req.from, missing };
    const settled = state === "green" || state === "failing" || state === "none";

    if (settled || !opts.wait || Date.now() + interval > deadline) {
      if (state === "green") return done(data);

      const hints: Record<CiState, string> = {
        green: "",
        failing: "read the failing check, fix it on the branch, push, and wait again",
        pending: opts.wait ? "still running at the timeout: wait again" : "wait for it: lth pr checks --wait",
        missing: `required checks have not reported yet (${missing.join(", ")}): wait again`,
        none: "no check ran on this commit: run the project's checks yourself",
      };

      return act(`CI is ${state}`, hints[state], data);
    }

    sleep(interval);
  }
}

/** Whether the task's log already holds an event with these fields. */
function logged(dir: string, match: Record<string, unknown>): boolean {
  try {
    return readFileSync(taskFiles(dir).events, "utf8")
      .split("\n")
      .filter(Boolean)
      .some((line) => {
        const e = JSON.parse(line) as Record<string, unknown>;

        return Object.entries(match).every(([k, v]) => e[k] === v);
      });
  } catch {
    return false;
  }
}

/**
 * `lth work close <issue> [--summary-file <f>] [--approve <hash>]`: after the user merged the pull
 * request, the summary posted through the preview, the issue closed if still open, its status cleared
 * and the task done. Running it again does nothing twice and says what it found.
 */
export function closeTask(
  forge: Forge,
  tracker: Tracker,
  issue: string,
  opts: { file?: string; approve?: string },
  cwd: string,
  home: string,
  ask: Ask,
): Result {
  const { dir, task } = currentTask(cwd, issue);
  const pr = forge.pullRequest(task.branch);

  if (!pr || pr.state !== "merged") {
    return act(
      `the pull request of ${task.branch} is ${pr ? pr.state : "not opened"}, not merged`,
      "close a task after the user merges its pull request",
    );
  }

  let summary: "posted" | "already" | "none" = "none";

  if (opts.file) {
    const preview = publishComment(tracker, issue, opts.file, undefined, cwd, home, ask);
    const hash = (preview.data as { hash?: string } | undefined)?.hash;
    const again = `lth work close ${quoted(issue)} --summary-file ${quoted(opts.file)}`;

    if (!hash) return preview;

    if (logged(dir, { event: "summary-posted", hash })) summary = "already";
    else if (opts.approve === undefined) return { ...preview, hint: `after the user's OK: ${again} --approve ${hash}` };
    else {
      const posted = publishComment(tracker, issue, opts.file, opts.approve, cwd, home, ask);

      if (posted.code !== 0) return { ...posted, hint: `preview it again: ${again}` };

      appendEvent(dir, { event: "summary-posted", hash });
      summary = "posted";
    }
  }

  const closed = tracker.closeIssue(issue);
  let status = "cleared";

  try {
    tracker.setStatus(issue, "");
  } catch (e) {
    status = `not cleared (${e instanceof Error ? e.message : String(e)})`;
  }

  const wasDone = task.state === "done";
  const final = wasDone ? task : task.state === "in_review" ? moveTask(dir, "done") : task;

  appendEvent(dir, { event: "closed", issue: closed, summary, status });

  return done({
    issue: closed,
    summary,
    status,
    task: wasDone ? "already done" : final.state === "done" ? "done" : `left ${final.state}: only a task in review moves to done`,
    pr,
  });
}
