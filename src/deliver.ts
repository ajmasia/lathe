import { specHash, verdictGate } from "./judge.ts";
import { reviewGate } from "./review.ts";
import { checkoutFor } from "./sessions.ts";
import { changedFiles, riskOf, riskText, sensitiveOf, withRisk } from "./risk.ts";
import { spawnSync } from "node:child_process";
import { approvals } from "./approvals.ts";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CheckRun, Forge, Tracker } from "./contract.ts";
import { getValue, readRepoConfig } from "./config.ts";
import { git } from "./git.ts";
import { repoIdentity } from "./identity.ts";
import { checkOutbound, ScanError } from "./outbound.ts";
import { answeredQueued, answerQueued, openQueued, queuedRefusal, type Answered, type Queued } from "./decisions.ts";
import { writeNote } from "./vault.ts";
import { act, done, LthError, type Result } from "./output.ts";
import { hashOf, publishComment, quoted, readBody, RECOVER, scan, secondReview } from "./publish.ts";
import type { Ask } from "./subagent.ts";
import {
  appendEvent,
  checkPattern,
  moveTask,
  readState,
  taskDir,
  taskFiles,
  taskOfBranch,
  tasksOn,
  writeState,
  type TaskState,
} from "./task.ts";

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

/** The moves that bring a task back to built, in order, as the state machine allows them. */
function toBuilt(task: TaskState): string {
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
 * `lth work push [--force]`: the task's branch, checked by the outbound scanner first (lathe runs git
 * itself, so no hook sees it). A rewrite goes only with `--force`, as a lease that must include the
 * remote tip. A branch behind its base is reported, not refused.
 */
export function pushTask(cwd: string, home: string, force: boolean, issue?: string): Result {
  const { dir, task } = currentTask(cwd, issue);

  // From the orchestrating session, the task's own worktree, once its report is for its HEAD (ADR 0017).
  cwd = checkoutFor(cwd, dir, task);

  if (!["built", "delivering", "in_review"].includes(task.state)) {
    return act(`the task is ${task.state}: only a built task is pushed`, toBuilt(task));
  }

  let warning: string | undefined;

  try {
    const results = checkOutbound(`git push origin ${quoted(task.branch)}`, cwd, home);
    const findings = results.flatMap((r) => r.findings);

    if (results.some((r) => r.truncated)) {
      warning = "WARNING: the outbound scanner checked only the newest unpushed commits of this push; the rest went unchecked.";
      appendEvent(dir, { event: "scanner-partial", action: "push" });
    }

    if (findings.length > 0) {
      const list = findings.map((f) => `${f.kind} in ${f.where}`).join("; ");

      return act(
        `This push would publish ${list}`,
        `Recover: take it out (amend or rewrite the commit), then lth work push ${quoted(task.issue)} again; if it is meant to be published, add the exact text as a line of ~/.config/lth/scanner/allow.`,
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

    // A rewrite or a stale lease; a server hook or rule refusing the push (`remote rejected`) is not one.
    if (/non-fast-forward|fetch first|stale info/.test(r.stderr) && !/remote rejected/.test(r.stderr)) {
      return act(
        `the push was refused: ${first}`,
        force
          ? "the remote has commits this branch never saw: fetch, look at them, and rebase on them before pushing again"
          : `the branch was rewritten or is behind its remote: after a rebase, lth work push ${quoted(task.issue)} --force`,
      );
    }

    throw new LthError(`git push failed: ${first}`, `fix what git says, then lth work push ${quoted(task.issue)} again`);
  }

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

/** How many pushes answering a red CI the deliver loop takes before the task goes to the user. */
export const CI_ATTEMPTS = 3;

/** The causes of a red CI a push answers as an attempt: a rebase onto the base, or a fix of the change. */
const ATTEMPTED = ["stale-base", "unknown"];

/** The task's event log, oldest first; empty when there is none yet. */
function eventsOf(dir: string): Record<string, unknown>[] {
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
function causeOf(events: Record<string, unknown>[], sha: string): string | undefined {
  const read = events.filter((e) => e.sha === sha && (e.event === "ci" || e.event === "ci-cause")).at(-1);

  return read?.state !== "green" && typeof read?.cause === "string" ? read.cause : undefined;
}

/** The attempts of the current CI loop: the last one recorded since CI was last green. */
function attemptsOf(dir: string): number {
  let attempts = 0;

  for (const e of eventsOf(dir)) {
    if (e.event === "ci" && e.state === "green") attempts = 0;

    if (e.event === "pushed" && typeof e.attempt === "number") attempts = e.attempt;
  }

  return attempts;
}

/** lathe's pull request shape: a Conventional Commits title and these sections, in its description. */
const TITLE = /^(feat|fix|docs|refactor|perf|test|build|ci|chore|style|revert)(\([a-z0-9][a-z0-9/._-]*\))?!?: \S.*$/;

const TITLE_MAX = 100;

/** The title pattern when the repo sets none: the title as given. */
const PR_TITLE = "{summary}";

/** The repo's pull request title pattern (`git.pr_title`), with `{summary}` (the title given) and `{ticket}`. */
function titlePattern(cwd: string): string {
  const set = getValue(readRepoConfig(repoIdentity(cwd).id), "git.pr_title");

  return typeof set === "string" && set !== "" ? checkPattern("git.pr_title", set, ["summary", "ticket"], "summary") : PR_TITLE;
}

/** The sections the author writes; lth adds Risk itself. */
const SECTIONS = ["Problem", "Solution", "Testing", "How to revert"];

/** A co-author trailer, whatever the agent; each agent's own attribution wording comes from its adapter. */
const CO_AUTHOR = /co-authored-by:/i;

/** What a pull request's title and description miss from the shape, or nothing. */
export function shapeProblems(title: string, body: string, closes: string, attribution?: RegExp, conventional = true): string[] {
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

  // A repo's own title pattern (`git.pr_title`) replaces Conventional Commits; the length still holds.
  if (conventional ? !TITLE.test(title) || title.length > TITLE_MAX : title.length > TITLE_MAX)
    problems.push(
      conventional
        ? "the title is not `type(scope): summary` (Conventional Commits, at most 100 characters)"
        : "the title, once the repo's pattern is applied, is over 100 characters",
    );

  for (const s of SECTIONS) if (!headings.includes(s.toLowerCase())) problems.push(`no \`## ${s}\` section`);

  // `Closes #12` must not pass for issue 1: the reference ends where the number does.
  const escaped = closes.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

  if (!new RegExp(`(^|\\s)${escaped}(?![\\w/-])`, "m").test(body)) problems.push(`no \`${closes}\` in the description`);

  if (CO_AUTHOR.test(body) || attribution?.test(body)) problems.push("an AI attribution line: lathe's pull requests carry none");

  return problems;
}

/** The pull request a stacked task's description starts with, or an error when the parent has none yet. */
function stackedOn(forge: Forge, cwd: string, base: string): { line?: string; base: string } {
  const { id } = repoIdentity(cwd);
  const parent = taskOfBranch(id, base);

  if (!parent) return { base };

  const pr = forge.pullRequest(base);

  if (!pr || pr.state === "closed") {
    throw new LthError(
      `this task is stacked on ${base}, which has no open pull request`,
      `open the pull request of task ${parent} first`,
      3,
    );
  }

  if (pr.state !== "merged") return { line: `Stacked on #${pr.number}: merge it first.`, base };

  // The parent is merged: its branch is done with, so the pull request goes where the parent's went.
  // The forge's own base for it: its branch may have been retargeted when its own parent merged.
  return { base: pr.base };
}

type Asked = { unverifiable: { n: number; criterion: string; why?: string }[]; decisions: { id: string; title: string }[] };

/**
 * What a preview's OK answered: the criteria the judge could not verify, the review's decisions and the
 * task's queued decisions (#142), by number and id; and the queued decisions answered before it, shown.
 */
const answeredNow = (unverifiable: Asked["unverifiable"], decisions: Asked["decisions"], queued: Queued[], shown: Answered[]) => ({
  unverifiable: unverifiable.map((c) => c.criterion),
  decisions: decisions.map((d) => d.id),
  queued: queued.map((q) => q.id),
  shown: shown.map((a) => a.id),
});

/** The user's OK on a preview accepts the proposals of the task's queued decisions it named. */
const acceptQueued = (dir: string, queued: Queued[]) =>
  answerQueued(
    dir,
    queued.map((q) => q.id),
    "the proposal, accepted in the pull request's preview",
    "preview",
  );

const QUEUED_ASK =
  "; and the task's queued decisions with the proposal it went on with: their OK accepts those, and a different answer goes back to the task's session with lth work send";

const ANSWERED_SHOW =
  "; and the task's queued decisions already answered (with lth decisions --accept, lth work send or an earlier preview), each with how and when: show them too";

/** What the user already answered for this pull request: in the preview that opened it, or in an adoption of it. */
function answeredBefore(dir: string, number: string): { unverifiable: Set<string>; decisions: Set<string>; queued: Set<string> } {
  const file = taskFiles(dir).events;
  const out = { unverifiable: new Set<string>(), decisions: new Set<string>(), queued: new Set<string>() };

  if (!existsSync(file)) return out;

  for (const line of readFileSync(file, "utf8").split("\n").filter(Boolean)) {
    const e = JSON.parse(line) as {
      event: string;
      number?: string;
      answered?: { unverifiable: string[]; decisions: string[]; queued?: string[]; shown?: string[] };
    };

    if ((e.event === "pr-opened" || e.event === "pr-adopted") && e.number === number && e.answered) {
      e.answered.unverifiable.forEach((c) => out.unverifiable.add(c));
      e.answered.decisions.forEach((d) => out.decisions.add(d));
      // A queued decision this pull request's preview answered, or showed answered: the user saw it.
      [...(e.answered.queued ?? []), ...(e.answered.shown ?? [])].forEach((q) => out.queued.add(q));
    }
  }

  return out;
}

/**
 * The task's open pull request, taken back after it passed the gates (#48): what the judge and the
 * review gave since it was opened (criteria not verified, decisions, declined findings) goes through a
 * preview and its approved hash first; with nothing new, it is adopted as it is.
 */
function adoptPr(
  forge: Forge,
  dir: string,
  task: TaskState,
  pr: { number: string; url: string },
  head: string,
  unverifiable: Asked["unverifiable"],
  decisions: Asked["decisions"],
  queued: Queued[],
  answered: Answered[],
  approve: string | undefined,
  cwd: string,
): Result {
  const before = answeredBefore(dir, pr.number);
  const newUnverifiable = unverifiable.filter((c) => !before.unverifiable.has(c.criterion));
  const newDecisions = decisions.filter((d) => !before.decisions.has(d.id));
  // A queued decision open in lathe's record was never answered: the record holds every answer.
  // One answered outside the preview since the pull request opened reaches the user here, before the merge.
  const newAnswered = answered.filter((a) => !before.queued.has(a.id));
  const asked = newUnverifiable.length > 0 || newDecisions.length > 0 || queued.length > 0 || newAnswered.length > 0;
  const repo = repoIdentity(cwd).id;
  const hash = hashOf(
    forge.name,
    repo,
    `adopt #${pr.number} ${task.branch}`,
    JSON.stringify({
      head,
      unverifiable: newUnverifiable.map((c) => c.criterion),
      decisions: newDecisions.map((d) => d.id),
      ...(queued.length > 0 ? { queued: queued.map((q) => q.id) } : {}),
      ...(newAnswered.length > 0 ? { answered: newAnswered.map((a) => `${a.id}:${a.by}:${a.at}`) } : {}),
    }),
  );

  if (asked && approve === undefined) {
    return act(
      `the pull request #${pr.number} is open: show the user what the judge and the review gave since it opened` +
        " (criteria the judge could not verify, decisions, declined findings with the author's reason, the task's queued decisions with their proposals, and those already answered with how and when), and take it back to review only after their OK",
      `after the user's OK: the same lth pr create with --approve ${hash}`,
      {
        pr: pr.number,
        url: pr.url,
        hash,
        ...(newUnverifiable.length > 0 ? { unverifiable: newUnverifiable } : {}),
        ...(newDecisions.length > 0 ? { decisions: newDecisions } : {}),
        ...(queued.length > 0 ? { queued } : {}),
        ...(newAnswered.length > 0 ? { answered: newAnswered } : {}),
      },
    );
  }

  if (asked && approve !== hash) {
    return act(
      "the approved hash is not this one: the commit, the verdict or the review changed since its preview",
      `preview it again: lth pr create ${quoted(task.issue)}`,
    );
  }

  if (task.state !== "in_review" || asked) {
    writeState(dir, { ...advance(dir, task, ["built", "delivering", "in_review"]), pr: pr.number });
    acceptQueued(dir, queued);
    appendEvent(dir, {
      event: "pr-adopted",
      number: pr.number,
      url: pr.url,
      answered: answeredNow(newUnverifiable, newDecisions, queued, newAnswered),
    });
  }

  return done({ task: readState(dir), pr, created: false });
}

/**
 * `lth pr create --title <t> --body-file <f> [--draft] [--approve <hash>]`: the task's pull request in
 * lathe's pull request shape, against the task's base (a stacked task's parent branch). Without `approve`: the shape,
 * the scanner and the second review, then the exact title, description and branch and their hash, exit
 * 3, nothing opened. With the approved hash: opened as previewed, assigned to the user, and the task
 * moves to in review.
 */
export function createPr(
  forge: Forge,
  tracker: Tracker,
  opts: { title: string; file: string; draft: boolean; approve?: string; attribution?: RegExp; issue?: string },
  cwd: string,
  home: string,
  ask: Ask,
): Result {
  const { dir, task } = currentTask(cwd, opts.issue);

  cwd = checkoutFor(cwd, dir, task);

  const existing = forge.pullRequest(task.branch);

  // A pull request already open (opened by hand, by a call that timed out after the forge took it, or
  // before a CI fix) is the task's: adopted on a built task once it passes the same gates (#48).
  // In review with its pull request open, it goes through the same checks: a commit pushed meanwhile,
  // or a decision raised before a move to in review by hand, is the user's to see first.
  const adopting = existing?.state === "open";
  const inReview = task.state === "in_review" && adopting;

  if (!["built", "delivering"].includes(task.state) && !inReview) {
    return act(`the task is ${task.state}: a pull request opens for a built task`, toBuilt(task));
  }

  // The judge and the review run on a built task: one in review goes back there first.
  const back = (hint: string) => (inReview ? `${toBuilt(task)}, then run both lenses and then the judge on it` : hint);

  const head = git(cwd, "rev-parse", "HEAD").out;
  const remote = git(cwd, "rev-parse", "--verify", "--quiet", `refs/remotes/origin/${task.branch}`).out;

  if (head !== remote)
    return act(`${task.branch} on the remote is not this commit`, back(`push it first: lth work push ${quoted(task.issue)}`));

  // Both lenses first, then the judge, in the build skill's order.
  const spec = specHash(tracker, task.issue);
  const reviewed = reviewGate(dir, task.issue, head, spec);

  if (reviewed.problem) return act(`the review does not allow it yet: ${reviewed.problem}`, back(reviewed.hint!));

  const gate = verdictGate(dir, task.issue, head, spec);

  if (gate.problem) return act(`the judge does not allow it yet: ${gate.problem}`, back(gate.hint!));

  const unverifiable = gate.unverifiable.map((c) => ({ n: c.n, criterion: c.criterion, ...(c.why ? { why: c.why } : {}) }));

  // The doubts the task went on with, each with its proposal: the user's OK accepts them (#142).
  const queued = openQueued(dir);
  // Those answered already, by any way: the preview shows each, with how and when (#142).
  const answered = answeredQueued(dir);

  const decisions = [
    ...reviewed.decisions.map((f) => ({ id: f.id, title: f.title, scenario: f.scenario })),
    ...reviewed.declined.map((f) => ({ id: f.id, title: f.title, scenario: f.scenario, declined: f.status.replace(/^declined: /, "") })),
  ];

  // What the forge says the pull request carries, not the local copy of the branch, which may be stale.
  if (existing && adopting && existing.headSha && existing.headSha !== head) {
    return act(
      `the pull request #${existing.number} carries ${existing.headSha.slice(0, 7)}, not this commit (${head.slice(0, 7)})`,
      back("fetch the branch and look at what it carries with the user; both lenses and then the judge run on the commit it carries"),
    );
  }

  if (existing && adopting) {
    return adoptPr(forge, dir, task, existing, head, unverifiable, decisions, queued, answered, opts.approve, cwd);
  }

  const closes = tracker.name === forge.name ? `Closes #${task.issue}` : task.url;
  const stacked = stackedOn(forge, cwd, task.base);
  const base = stacked.base;
  // lth writes the Risk section from the change itself (#38), under the author's own when there is one.
  const body = withRisk(
    (stacked.line ? `${stacked.line}\n\n` : "") + readBody(opts.file),
    riskText(riskOf(changedFiles(cwd, base, task.base), sensitiveOf(cwd))),
  );
  const pattern = titlePattern(cwd);
  const title = pattern.replace(/\{(summary|ticket)\}/g, (_, f: string) => (f === "summary" ? opts.title : (task.ticket ?? task.issue)));
  const problems = shapeProblems(title, body, closes, opts.attribution, pattern === PR_TITLE);

  if (problems.length > 0) {
    return act(
      `this pull request does not follow the shape: ${problems.join("; ")}`,
      "fix the title or the description, then preview again",
      {
        problems,
      },
    );
  }

  const text = `${title}\n\n${body}`;
  const scans = [task.branch, title, body].map((t, i) => scan(t, cwd, home, ["the branch name", "the title", "the description"][i]));
  const findings = scans.flatMap((s) => s.findings);
  const scanWarning = scans.find((s) => s.warning)?.warning;

  if (findings.length > 0) {
    return act(`This pull request would publish ${findings.map((f) => `${f.kind} in ${f.where}`).join("; ")}`, RECOVER);
  }

  const repo = repoIdentity(cwd).id;
  // The user's OK on the preview is also their answer to the criteria the judge could not verify.
  // So is it to the review's decisions.
  const asked =
    (unverifiable.length > 0 ? `\n\nunverifiable: ${unverifiable.map((c) => c.n).join(",")} @ ${head}` : "") +
    (decisions.length > 0 ? `\n\ndecisions: ${decisions.map((d) => d.id).join(",")} @ ${head}` : "") +
    (queued.length > 0 ? `\n\nqueued: ${queued.map((q) => q.id).join(",")} @ ${head}` : "") +
    (answered.length > 0 ? `\n\nanswered: ${answered.map((a) => `${a.id}:${a.by}:${a.at}`).join(",")}` : "");
  const hash = hashOf(forge.name, repo, `${base}<-${task.branch}${opts.draft ? " draft" : ""}`, text + asked);
  const again = `lth pr create ${quoted(task.issue)} --title ${quoted(opts.title)} --body-file ${quoted(opts.file)}${opts.draft ? " --draft" : ""}`;

  if (opts.approve === undefined) {
    const review = secondReview(forge, text, cwd, ask);
    const preview = {
      forge: forge.name,
      repo,
      head: task.branch,
      base,
      draft: opts.draft,
      title,
      body,
      hash,
      ...(review ? { review } : {}),
      ...(unverifiable.length > 0 ? { unverifiable } : {}),
      reviews: reviewed.summary,
      ...(decisions.length > 0 ? { decisions } : {}),
      ...(queued.length > 0 ? { queued } : {}),
      ...(answered.length > 0 ? { answered } : {}),
    };
    const warnings = [
      ...(scanWarning ? [scanWarning] : []),
      ...(review && !review.ran
        ? [`WARNING: the second review did not run (${review.reason}); nobody but the scanner checked this text.`]
        : []),
    ];

    if (warnings.length > 0) Object.assign(preview, { warning: warnings.join(" ") });

    return act(
      "preview: show this exact title, description and branch (and the second review, if any) to the user, and open it only after their OK" +
        (unverifiable.length > 0 ? "; show them too the criteria the judge could not verify: their OK answers those" : "") +
        (decisions.length > 0
          ? "; and the review's findings that need their decision, the declined ones with the author's reason: their OK answers those"
          : "") +
        (queued.length > 0 ? QUEUED_ASK : "") +
        (answered.length > 0 ? ANSWERED_SHOW : ""),
      `after the user's OK: ${again} --approve ${hash}`,
      preview,
    );
  }

  if (opts.approve !== hash)
    return act("the title, description, branch or base changed since its preview, so nothing was opened", `preview it again: ${again}`);

  if (forge.readOnly) throw new LthError(`${forge.name} is read-only`, "open it through a forge that can write");

  const opened = forge.createPullRequest({
    title,
    body,
    head: task.branch,
    base,
    draft: opts.draft,
    assignee: forge.viewer(),
  });
  const moved = advance(dir, task, ["built", "delivering", "in_review"]);

  writeState(dir, { ...moved, base, pr: opened.number });
  acceptQueued(dir, queued);
  appendEvent(dir, {
    event: "pr-opened",
    hash,
    number: opened.number,
    url: opened.url,
    answered: answeredNow(unverifiable, decisions, queued, answered),
  });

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

/** Where the base stands for a failure: how far behind the branch is, and which of its failing checks are red on the base too. */
function baseOf(forge: Forge, pr: { base: string; headSha: string }, failing: string[]) {
  const cmp = forge.compare(pr.base, pr.headSha);
  const red = cmp ? forge.checks(cmp.baseSha).filter((c) => c.state === "failure") : [];

  return {
    branch: pr.base,
    behindBy: cmp ? cmp.behindBy : null,
    redOnBase: failing.filter((name) => red.some((c) => c.name === name)),
  };
}

/**
 * A failure classified in the order it is handled: a stale base (update, fix nothing), red on the base
 * too (the user's), red again after a rerun (the user's), else to read: flaky or this change's.
 */
function classify(base: ReturnType<typeof baseOf>, failing: string[], rerun: boolean, issue: string) {
  const own = failing.filter((name) => !base.redOnBase.includes(name));

  if (base.behindBy !== null && base.behindBy > 0)
    return {
      cause: "stale-base",
      hint: `the branch is ${base.behindBy} commits behind ${base.branch}: update it onto ${base.branch}, push, and wait again; fix nothing yet`,
    };

  if (own.length === 0)
    return {
      cause: "red-on-base",
      hint: `${failing.join(", ")} red on ${base.branch} too: not this change's; tell the user and change nothing`,
    };

  if (rerun) return { cause: "red-after-rerun", hint: `${own.join(", ")} red again after running it again: hand it to the user` };

  return {
    cause: "unknown",
    hint:
      `read ${own.join(", ")}: flaky (a timeout, the network, the runner), run it again once with lth pr checks ${issue} --rerun; ` +
      "caused by this change, fix it on the branch, push, and wait again",
  };
}

/**
 * `lth pr checks [<issue>] [--wait] [--timeout <s>] [--missing-after <s>] [--rerun]`: the task's pull
 * request's CI, typed, a failure with where its base stands; with `--wait`, until it settles, and a
 * required check that has not reported `missingAfter` seconds after the others settled is named
 * missing instead of waited on. `--rerun` starts a failure's failed jobs again, once per commit.
 */
export function prChecks(
  forge: Forge,
  cwd: string,
  opts: { issue?: string; wait: boolean; timeout: number; missingAfter: number; rerun: boolean },
): Result {
  const { dir, task } = currentTask(cwd, opts.issue);
  const interval = Number(process.env.LTH_POLL_MS) || 30_000;
  const deadline = Date.now() + opts.timeout * 1000;
  const ranAgain = (sha: string) => logged(dir, { event: "ci-rerun", sha });
  let missingSince: number | undefined;

  for (;;) {
    const pr = forge.pullRequest(task.branch);

    if (!pr) return act(`${task.branch} has no pull request`, `open it with lth pr create ${quoted(task.issue)}`);

    // The pull request's own base: a stacked one may have been retargeted since the task recorded it.
    const req = required(forge, cwd, pr.base);
    const checks = forge.checks(pr.headSha);
    const { state, missing } = ciState(checks, req.names);

    if (opts.rerun) return rerun(forge, dir, task.issue, pr.headSha, state, ranAgain(pr.headSha));

    const data: Record<string, unknown> = { pr, state, checks, required: req.names, requiredFrom: req.from, missing };

    // "After the others settled" needs others: with no check started yet, CI may not have begun.
    missingSince = state === "missing" && checks.length > 0 ? (missingSince ?? Date.now()) : undefined;

    // Required checks still missing a while after every other check settled may never report.
    const given = missingSince !== undefined && opts.wait && Date.now() - missingSince >= opts.missingAfter * 1000;
    // The forge starts a rerun on its own time: right after it, the old failure is still the latest.
    const rerunStarting = state === "failing" && opts.wait && Date.now() - rerunAt(dir, pr.headSha) < RERUN_GRACE_MS;
    // `none` right after a push may be CI not started yet: a wait keeps waiting for it, up to the timeout.
    const settled = state === "green" || (state === "failing" && !rerunStarting) || given || (state === "none" && !opts.wait);

    if (settled || !opts.wait || Date.now() + interval > deadline) {
      if (state === "green") {
        settledCi(dir, pr.headSha, state, checks);

        return done(data);
      }

      if (state === "failing") {
        const failing = checks.filter((c) => c.state === "failure").map((c) => c.name);
        const base = baseOf(forge, pr, failing);
        const rerunDone = ranAgain(pr.headSha);
        const starting = Date.now() - rerunAt(dir, pr.headSha) < RERUN_GRACE_MS;
        const { cause, hint } = starting
          ? {
              cause: "rerun-starting",
              hint: `ran again moments ago, the forge may still show the old failure: lth pr checks ${task.issue} --wait`,
            }
          : classify(base, failing, rerunDone, task.issue);
        const attempts = attemptsOf(dir);
        // Rebases and fixes share one limit: past it, neither is tried again (#106).
        const spent = attempts >= CI_ATTEMPTS && ATTEMPTED.includes(cause);

        if (!starting) {
          settledCi(dir, pr.headSha, state, checks, cause);

          // A later read may classify the same red otherwise (the base moved, a rerun ran): a push answers the latest.
          if (causeOf(eventsOf(dir), pr.headSha) !== cause) appendEvent(dir, { event: "ci-cause", sha: pr.headSha, cause });
        }

        return act(
          "CI is failing",
          spent ? `${attempts} attempts did not turn CI green: hand it to the user instead of rebasing or fixing again` : hint,
          { ...data, base, rerun: rerunDone, cause, attempts },
        );
      }

      const hints: Record<Exclude<CiState, "green" | "failing">, string> = {
        pending: opts.wait ? "still running at the timeout: wait again" : `wait for it: lth pr checks ${quoted(task.issue)} --wait`,
        missing: given
          ? `required checks ${missing.join(", ")} have not reported ${opts.missingAfter} s after the others settled and may never report: tell the user`
          : `required checks have not reported yet (${missing.join(", ")}): wait again`,
        none: "no check ran on this commit: run the project's checks yourself",
      };

      return act(`CI is ${state}`, hints[state], data);
    }

    sleep(interval);
  }
}

/**
 * The first time CI settles each way on a commit, for lth metrics' CI waits and fix loops (#64): when
 * the forge says it settled (red at the first failure, green at the last check to finish), since lth
 * may see it much later, and a failure's cause, so a push that only catches up with its base is no fix.
 */
function settledCi(dir: string, sha: string, state: "green" | "failing", checks: CheckRun[], cause?: string): void {
  if (logged(dir, { event: "ci", sha, state })) return;

  const times = checks
    .filter((c) => state === "green" || c.state === "failure")
    .map((c) => Date.parse(c.completedAt ?? ""))
    .filter((t) => !Number.isNaN(t));
  const settledAt =
    times.length > 0 ? { settledAt: new Date(state === "green" ? Math.max(...times) : Math.min(...times)).toISOString() } : {};

  appendEvent(dir, { event: "ci", sha, state, ...settledAt, ...(cause ? { cause } : {}) });
}

/** How long a wait after a rerun reads a failure as the old one, not yet replaced by the rerun. */
const RERUN_GRACE_MS = 120_000;

/** When the commit's failure was last run again, in ms since the epoch; 0 when it never was. */
function rerunAt(dir: string, sha: string): number {
  return eventsOf(dir)
    .filter((e) => e.event === "ci-rerun" && e.sha === sha)
    .reduce((latest, e) => Math.max(latest, Date.parse(String(e.at ?? "")) || 0), 0);
}

/** Starts a failure's failed jobs again, once per commit, recorded in the task's log. */
function rerun(forge: Forge, dir: string, issue: string, sha: string, state: CiState, already: boolean): Result {
  if (state !== "failing") return act(`CI is ${state}: nothing failed to run again`, `lth pr checks ${issue} --wait`);

  if (already)
    return act(
      `${sha.slice(0, 12)} already ran again once`,
      Date.now() - rerunAt(dir, sha) < RERUN_GRACE_MS
        ? `it ran again moments ago: wait for it with lth pr checks ${issue} --wait`
        : "red again after running it again: hand it to the user",
    );

  const runs = forge.rerunFailed(sha);

  if (runs === 0)
    return act(
      "no failed run on this commit could start again",
      "the failure comes from a check the forge cannot run again: tell the user",
    );

  appendEvent(dir, { event: "ci-rerun", sha, runs });

  return done({ sha, runs, next: `lth pr checks ${issue} --wait` });
}

/** Whether the task's log already holds an event with these fields. */
function logged(dir: string, match: Record<string, unknown>): boolean {
  return eventsOf(dir).some((e) => Object.entries(match).every(([k, v]) => e[k] === v));
}

/** The closing note with the pull request's link, written in the task's folder; the link is added only when missing. */
function withPrLink(dir: string, file: string | undefined, url: string): string {
  const text = file ? readBody(file, "the summary") : "";
  const note = text.includes(url) ? text : `${text.trimEnd()}${text.trim() === "" ? "" : "\n\n"}Pull request: ${url}\n`;
  const out = join(dir, "closing-note.md");

  writeFileSync(out, note, { mode: 0o600 });

  return out;
}

/**
 * After a merge, the tasks stacked on the merged branch go where it went (#161): each one's open pull
 * request is retargeted onto that base unless the forge already moved it, and its task's base follows.
 * A branch now behind its base is said to need a rebase, with its command; nothing is rebased or pushed.
 */
function restack(forge: Forge, repoId: string, merged: { branch: string; base: string; headSha: string }) {
  return tasksOn(repoId, merged.branch)
    .filter(({ task }) => task.state !== "done")
    .map(({ dir, task }) => {
      // One stacked task the forge fails on does not hide the others: its base stays, so closing again retries it.
      try {
        return restackOne(forge, dir, task, merged);
      } catch (e) {
        return {
          issue: task.issue,
          from: merged.branch,
          retargeted: `not retargeted (${e instanceof Error ? e.message : String(e)}): close it again to retry`,
        };
      }
    });
}

function restackOne(forge: Forge, dir: string, task: TaskState, merged: { branch: string; base: string; headSha: string }) {
  const pull = forge.pullRequest(task.branch);
  let retargeted: string;
  // Where it goes: the merged base, or where the forge already moved its pull request.
  let to: string | undefined = merged.base;

  if (!pull || pull.state !== "open") retargeted = "no open pull request";
  else if (pull.base !== merged.branch) {
    retargeted = "already";
    to = pull.base;
  } else {
    try {
      forge.retarget(pull.number, merged.base);
      retargeted = "retargeted";
    } catch (e) {
      to = undefined;
      retargeted = `not retargeted (${e instanceof Error ? e.message : String(e)}): close it again to retry, or move it onto ${merged.base} on the forge`;
    }
  }

  appendEvent(dir, { event: "retargeted", from: merged.branch, to: to ?? null, retargeted, ...(pull ? { pr: pull.number } : {}) });

  if (to !== undefined) writeState(dir, { ...task, base: to });

  // The forge compares commits: the pull request's head, when it has one. The move is done by now: a
  // compare that fails only leaves the rebase unknown.
  let behind = 0;
  let unknown: string | undefined;

  try {
    behind = to !== undefined && pull ? (forge.compare(to, pull.headSha)?.behindBy ?? 0) : 0;
  } catch (e) {
    unknown = `unknown: ${e instanceof Error ? e.message : String(e)}; check whether ${task.branch} is behind ${to}`;
  }

  return {
    issue: task.issue,
    ...(pull ? { pr: pull.number } : {}),
    from: merged.branch,
    to: to ?? null,
    retargeted,
    ...(unknown ? { rebase: unknown } : {}),
    ...(behind > 0 && to !== undefined
      ? {
          rebase: {
            behindBy: behind,
            // From the forge's base, fetched, and from the merged pull request's last commit: the local
            // branches may lack what the forge got.
            command: `git fetch origin ${quoted(to)} && git rebase --onto ${quoted(`origin/${to}`)} ${quoted(merged.headSha)} ${quoted(task.branch)}`,
            detail: `${task.branch} is ${behind} commit(s) behind ${to}: tell its session; the rebase is never forced: push it with --force only on the user's yes`,
          },
        }
      : {}),
  };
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
  const open = queuedRefusal(dir, issue, pr?.state === "merged");

  if (open) return open;

  if (!pr || pr.state !== "merged") {
    return act(
      `the pull request of ${task.branch} is ${pr ? pr.state : "not opened"}, not merged`,
      "close a task after the user merges its pull request",
    );
  }

  let summary: "posted" | "already" | "none" = "none";
  let summaryUrl: string | undefined;
  let policy = false;
  // A tracker apart from the forge knows nothing of the pull request: the closing note links it.
  const file = tracker.name === forge.name || tracker.readOnly ? opts.file : withPrLink(dir, opts.file, pr.url);

  if (file) {
    const preview = publishComment(tracker, issue, file, undefined, cwd, home, ask);
    const hash = (preview.data as { hash?: string } | undefined)?.hash;
    const again = `lth work close ${quoted(issue)}${opts.file ? ` --summary-file ${quoted(opts.file)}` : ""}`;

    if (!hash) return preview;

    if (logged(dir, { event: "summary-posted", hash })) summary = "already";
    else {
      // ADR 0023: with policy, a clean preview of a merged pull request's summary is its own approval, once per task.
      policy =
        opts.approve === undefined &&
        approvals(cwd) === "policy" &&
        cleanPreview(preview.data) &&
        !logged(dir, { event: "summary-posted" });

      if (opts.approve === undefined && !policy) return { ...preview, hint: `after the user's OK: ${again} --approve ${hash}` };

      const posted = publishComment(tracker, issue, file, policy ? hash : opts.approve, cwd, home, ask);

      if (posted.code !== 0) return { ...posted, hint: `preview it again: ${again}` };

      summaryUrl = (posted.data as { url?: string } | undefined)?.url;
      appendEvent(dir, { event: "summary-posted", hash, ...(policy ? { policy: true, url: summaryUrl } : {}) });
      summary = "posted";
    }
  }

  // A tracker that says it is read-only is never written to: the user closes the issue by hand.
  const closed = tracker.readOnly ? `not closed: ${tracker.name} is read-only, close it by hand` : tracker.closeIssue(issue);
  let status = tracker.readOnly ? "not cleared: read-only tracker" : "cleared";

  if (!tracker.readOnly) {
    try {
      tracker.setStatus(issue, "");
    } catch (e) {
      status = `not cleared (${e instanceof Error ? e.message : String(e)})`;
    }
  }

  const wasDone = task.state === "done";
  // A pull request opened or merged outside lth is the task's too: the task goes through review to done.
  const final =
    wasDone || !["built", "delivering", "in_review"].includes(task.state)
      ? task
      : advance(dir, task, ["built", "delivering", "in_review", "done"]);

  appendEvent(dir, { event: "closed", issue: closed, summary, status });

  const stacked = restack(forge, repoIdentity(cwd).id, { branch: task.branch, base: pr.base, headSha: pr.headSha });

  // What was learned outlives the task: its note in the vault, when the repo has one.
  // Only once the task is done: a note written earlier would hold an unfinished task, and never be written again.
  const note = final.state === "done" ? writeNote(dir, final, cwd, home, pr.url) : { note: "not written: the task is not done" };

  if ("written" in note && note.written) appendEvent(dir, { event: "note-written", note: note.note });

  return done({
    issue: closed,
    summary,
    status,
    stacked,
    note,
    task: wasDone ? "already done" : final.state === "done" ? "done" : `left ${final.state}: only a task in review moves to done`,
    pr,
    ...(summaryUrl ? { summaryUrl } : {}),
    ...(policy ? { byPolicy: true, told: "posted by the approval policy (ADR 0023) without a preview: tell the user what it posted" } : {}),
  });
}

/**
 * Whether a comment's preview leaves nothing for the user to weigh: no warning (a scanner or a second review that
 * did not run), no second review finding, and nobody it would notify.
 */
function cleanPreview(data: unknown): boolean {
  const preview = (data ?? {}) as {
    warning?: string;
    review?: { ran: boolean; findings?: string[] };
    notifies?: unknown;
    mentionedInText?: unknown;
  };

  if (preview.warning || preview.notifies || preview.mentionedInText) return false;

  return !preview.review || (preview.review.ran && (preview.review.findings ?? []).length === 0);
}
