import type { CheckRun, Forge } from "./contract.ts";
import { getValue, readRepoConfig } from "./config.ts";
import { repoIdentity } from "./identity.ts";
import { act, done, type Result } from "./output.ts";
import { quoted } from "./publish.ts";
import { appendEvent } from "./task.ts";
import { ATTEMPTED, CI_ATTEMPTS, attemptsOf, causeOf, currentTask, eventsOf } from "./deliver-push.ts";
import { logged } from "./deliver-close.ts";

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
