import { existsSync, readFileSync } from "node:fs";
import { done, LthError, type Result } from "./output.ts";
import { readState, taskDir, taskFiles, type State } from "./task.ts";
import { listTasks } from "./worktree.ts";
import { OUTCOMES, type Outcome } from "./metrics-outcomes.ts";

/**
 * `lth metrics` (#64): a task's numbers, read from its event log (ADR 0006), and their totals over
 * the repo's closed tasks. Times are wall-clock seconds. Tokens and cost need the agent's transcripts
 * and are left for later (ADR 0016).
 */

export type Event = { at: string; event: string; [field: string]: unknown };

export interface CiWait {
  sha: string;
  seconds: number;
  state: string;
}

export interface TaskMetrics {
  /** Seconds spent in each state the task went through. */
  states: Partial<Record<State, number>>;
  judgeRounds: number;
  reviewRounds: Record<string, number>;
  /** Seconds each lens's rounds took, together; null for a lens whose log predates timing rounds (#178). */
  reviewTime: Record<string, number | null>;
  /** Seconds the judge's rounds took, together; null when its log predates timing them. */
  judgeTime: number | null;
  /** How many findings closed with each outcome; all zero until the task closes (#178). */
  outcomes: Record<Outcome, number>;
  /** Each pushed commit's wait for CI to settle on it; null when the log predates recording CI. */
  ciWaits: CiWait[] | null;
  ciWait: number | null;
  /** Pushes that followed a red CI on the commit before; null when the log predates recording CI. */
  fixLoops: number | null;
  reruns: number;
}

export interface Total {
  sum: number;
  mean: number;
}

const NOT_MEASURED = {
  tokens: "needs the agent's transcripts: left for later",
  cost: "needs the agent's transcripts: left for later",
};

const TIMES = "wall-clock seconds, not active time";

const seconds = (from: string, to: number) => Math.round((to - Date.parse(from)) / 1000);

/** The time in each state: from `started` in new, through each move; the current state runs until `now`. */
function timeInStates(events: Event[], now: Date): Partial<Record<State, number>> {
  const states: Partial<Record<State, number>> = {};
  let current: { state: State; since: string } | undefined;

  const close = (until: number) => {
    if (current) states[current.state] = (states[current.state] ?? 0) + seconds(current.since, until);
  };

  for (const e of events) {
    if (e.event === "started" && !current) current = { state: "new", since: e.at };

    if (e.event === "moved") {
      close(Date.parse(e.at));
      current = e.to === "done" ? undefined : { state: e.to as State, since: e.at };

      if (e.to === "done") break;
    }
  }

  close(now.getTime());

  return states;
}

/** The causes of a red CI that a push answers by catching up with the base, not by fixing the change. */
const CATCHING_UP = ["stale-base", "red-on-base"];

/**
 * Each pushed commit's first settling of CI, from its first push, and the pushes that followed a red
 * one. A commit pushed again counts once. CI settles when the forge says it did, else when lth saw it.
 * A task never pushed, never seen settling, or whose log predates recording the commit, has none: null.
 */
function ci(events: Event[]): { waits: CiWait[]; fixLoops: number } | null {
  const pushes = events
    .filter((e) => e.event === "pushed" && typeof e.sha === "string")
    .filter((e, i, all) => all.findIndex((p) => p.sha === e.sha) === i);

  const settled = events.filter((e) => e.event === "ci");

  if (pushes.length === 0 || settled.length === 0) return null;

  const waits: CiWait[] = [];
  let fixLoops = 0;

  pushes.forEach((push, i) => {
    const pushedAt = Date.parse(push.at);
    const first = settled.find((e) => e.sha === push.sha && Date.parse(e.at) >= pushedAt);

    if (first) {
      const end = typeof first.settledAt === "string" ? Date.parse(first.settledAt) : Date.parse(first.at);

      waits.push({ sha: String(push.sha), seconds: seconds(push.at, Math.max(end, pushedAt)), state: String(first.state) });
    }

    const before = pushes[i - 1];
    const last = before && settled.filter((e) => e.sha === before.sha && Date.parse(e.at) <= pushedAt).at(-1);

    // A push after a stale base or a base red too only catches up: nothing of the change was fixed.
    if (last?.state === "failing" && !CATCHING_UP.includes(String(last.cause))) fixLoops++;
  });

  return { waits, fixLoops };
}

/** The seconds the rounds took, together; null when any of them was not timed (a log from before #178). */
function timeOf(rounds: Event[]): number | null {
  if (rounds.length === 0 || rounds.some((e) => typeof e.seconds !== "number")) return null;

  return rounds.reduce((s, e) => s + (e.seconds as number), 0);
}

export function taskMetrics(events: Event[], now: Date): TaskMetrics {
  const reviewRounds: Record<string, number> = {};

  for (const e of events) if (e.event === "reviewed") reviewRounds[String(e.lens)] = (reviewRounds[String(e.lens)] ?? 0) + 1;

  const reviewTime = Object.fromEntries(
    Object.keys(reviewRounds).map((lens) => [lens, timeOf(events.filter((e) => e.event === "reviewed" && String(e.lens) === lens))]),
  );
  const judged = events.filter((e) => e.event === "judged");
  const outcomes = Object.fromEntries(OUTCOMES.map((o) => [o, 0])) as Record<Outcome, number>;

  for (const e of events) if (e.event === "finding" && OUTCOMES.includes(e.outcome as Outcome)) outcomes[e.outcome as Outcome]++;

  const waits = ci(events);

  return {
    states: timeInStates(events, now),
    judgeRounds: judged.length,
    reviewRounds,
    reviewTime,
    judgeTime: timeOf(judged),
    outcomes,
    ciWaits: waits?.waits ?? null,
    ciWait: waits ? waits.waits.reduce((s, w) => s + w.seconds, 0) : null,
    fixLoops: waits?.fixLoops ?? null,
    reruns: events.filter((e) => e.event === "ci-rerun").length,
  };
}

export function readEvents(dir: string): Event[] {
  const file = taskFiles(dir).events;

  if (!existsSync(file)) return [];

  return readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .flatMap((line) => {
      try {
        return [JSON.parse(line) as Event];
      } catch {
        return [];
      }
    });
}

const total = (values: number[], over = values.length): Total => {
  const sum = values.reduce((s, v) => s + v, 0);

  return { sum, mean: over === 0 ? 0 : Math.round((sum / over) * 10) / 10 };
};

/** A total over the tasks with a time recorded, and how many they are. */
const timed = (values: (number | null | undefined)[]) => {
  const known = values.filter((v): v is number => typeof v === "number");

  return { ...total(known), tasks: known.length };
};

/** `lth metrics [<issue>]`: one task's numbers, or their totals over the repo's closed tasks. */
export function metricsCommand(repoId: string, issue: string | undefined, now = new Date()): Result {
  if (issue !== undefined) {
    const dir = taskDir(repoId, issue);
    const task = readState(dir);

    if (!task) throw new LthError(`no task for ${issue}`, "lth status lists the repo's tasks");

    return done({ issue, state: task.state, metrics: taskMetrics(readEvents(dir), now), times: TIMES, notMeasured: NOT_MEASURED });
  }

  const closed = listTasks(repoId)
    .filter(({ task }) => task.state === "done")
    .sort((a, b) => a.task.issue.localeCompare(b.task.issue, undefined, { numeric: true }));
  const all = closed.map(({ dir }) => taskMetrics(readEvents(dir), now));
  const n = all.length;
  const recorded = all.filter((m) => m.ciWait !== null);
  const states = [...new Set(all.flatMap((m) => Object.keys(m.states) as State[]))];
  const lenses = [...new Set(all.flatMap((m) => Object.keys(m.reviewRounds)))];
  // The outcomes, and the rate of false findings, over the tasks that recorded them (#178).
  const withOutcomes = all.filter((m) => OUTCOMES.some((o) => m.outcomes[o] > 0));
  const outcomes = Object.fromEntries(OUTCOMES.map((o) => [o, withOutcomes.reduce((s, m) => s + m.outcomes[o], 0)])) as Record<
    Outcome,
    number
  >;
  const findings = OUTCOMES.reduce((s, o) => s + outcomes[o], 0);

  return done({
    issues: closed.map(({ task }) => task.issue),
    tasks: n,
    states: Object.fromEntries(
      states.map((s) => [
        s,
        total(
          all.map((m) => m.states[s] ?? 0),
          n,
        ),
      ]),
    ),
    judgeRounds: total(all.map((m) => m.judgeRounds)),
    reviewRounds: Object.fromEntries(lenses.map((l) => [l, total(all.map((m) => m.reviewRounds[l] ?? 0))])),
    // Times over the tasks whose rounds were timed only: one from before #178 would count as zero.
    reviewTime: Object.fromEntries(lenses.map((l) => [l, timed(all.map((m) => m.reviewTime[l]))])),
    judgeTime: timed(all.map((m) => m.judgeTime)),
    outcomes,
    falsePositives: {
      rate: findings === 0 ? 0 : Math.round((outcomes.false / findings) * 1000) / 1000,
      false: outcomes.false,
      findings,
      tasks: withOutcomes.length,
    },
    ciWait: { ...total(recorded.map((m) => m.ciWait!)), tasks: recorded.length },
    fixLoops: { ...total(recorded.map((m) => m.fixLoops!)), tasks: recorded.length },
    reruns: total(all.map((m) => m.reruns)),
    unrecorded: n - recorded.length,
    times: TIMES,
    notMeasured: NOT_MEASURED,
  });
}
