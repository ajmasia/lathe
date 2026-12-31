import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { branchType } from "./labels.ts";
import { LthError } from "./output.ts";
import { repoStateDir, stateHome } from "./paths.ts";

/**
 * A task's state (ADR 0006): a work file the agent edits, a state file and an append-only event log
 * that only `lth` commands write, in the repo's state directory, never in the repo.
 */

export const STATES = ["new", "aligned", "building", "built", "delivering", "in_review", "done", "blocked"] as const;

export type State = (typeof STATES)[number];

/** The moves forward and the moves back to building (from delivering: a different answer to a queued decision, #142); `blocked` is reached from any state but done and left only to where it came from. */
const MOVES: Record<Exclude<State, "blocked">, State[]> = {
  new: ["aligned"],
  aligned: ["building"],
  building: ["built"],
  built: ["delivering", "building"],
  delivering: ["in_review", "building"],
  in_review: ["done", "building"],
  done: [],
};

/** The next step for each state, as `lth resume` says it. */
const NEXT: Record<State, string> = {
  new: "align the task with the user, then lth work move <issue> aligned",
  aligned: "start building: lth work move <issue> building",
  building: "build to the criteria with evidence for each, then lth work move <issue> built",
  built: "deliver: lth work move <issue> delivering",
  delivering: "push and open the pull request, then lth work move <issue> in_review",
  in_review: "wait for the review and the merge; after the merge, lth work move <issue> done",
  done: "nothing: the task is done",
  blocked: "solve what blocks it, then lth work move <issue> <the state it came from>",
};

/** A text the user accepted for one task (ADR 0047): it counts only while its author and words are the ones accepted. */
export interface Accepted {
  /** `issue`: the criteria in the body of an issue someone else wrote. */
  kind: "agreement" | "handover" | "issue";
  /** The comment's id, or the issue's. */
  id: string;
  author: string;
  hash: string;
  at: string;
}

export interface TaskState {
  issue: string;
  title: string;
  url: string;
  branch: string;
  base: string;
  state: State;
  /** Where a blocked task returns to. */
  before?: State;
  /** The judge's rounds in a row with a criterion not met, since it last passed or the user approved an unblock (ADR 0012: at most three; #43). */
  judgeRounds?: number;
  /** Kept from before ADR 0025, read by nothing: the review's rounds per lens. */
  reviewRounds?: Partial<Record<"code" | "security", number>>;
  /** The review's last round, every lens's together (ADR 0025): its number, never reset, the commit it looked at and what the user had said by then. */
  reviewRound?: { n: number; head: string; mark: number };
  /** The issue's id as its tracker shows it (a ClickUp task's custom id), for branch and title patterns. */
  ticket?: string;
  /** The status the issue was moved to, once the tracker took it. */
  issueStatus?: string;
  /** The number of the task's pull request, once lth opened it. */
  pr?: string;
  /** The task's own worktree, outside the repo, and the port it was given. */
  worktree?: string;
  port?: number;
  /** Another tool made the worktree and runs the session (ADR 0036): lathe never removes it nor stops anything there. */
  external?: true;
  /** The repo's `risk.tier2` when the task started: the gate holds the task to it and to the current one (#137). */
  tier2?: string[];
  /** The repo's `ui.paths` when the task started, held to in the same way (ADR 0039). */
  uiPaths?: string[];
  /** The issue's `area/*` labels when it started, to warn about overlapping tasks. */
  areas?: string[];
  /** The texts by others the user accepted for this task, and the handover it was taken up from. */
  accepted?: Accepted[];
  /** Handed over from this machine and not taken back: nothing builds it here. `hash` is the published text's. */
  handedOver?: { at: string; commit: string; url: string; hash: string };
  updatedAt: string;
}

export const isState = (s: string): s is State => (STATES as readonly string[]).includes(s);

/** Refuses to go on with a task handed over from this machine, until it is taken back (ADR 0047). */
export function refuseHandedOver(task: TaskState): void {
  if (!task.handedOver) return;

  throw new LthError(
    `task ${task.issue} was handed over at ${task.handedOver.commit.slice(0, 7)}: it is not built on this machine until it is taken back`,
    `take it back, through the user's OK: lth work take ${task.issue}`,
    3,
  );
}

/** The states a task in `from` may move to. */
export function allowedMoves(from: State, before?: State): State[] {
  if (from === "blocked") return before ? [before] : [];

  return from === "done" ? [] : [...MOVES[from], "blocked"];
}

/** An issue id as a folder name: refused when it could climb out of the tasks folder. */
export function taskId(issue: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(issue) || issue.includes("..")) {
    throw new LthError(`not a task id: ${issue}`, "give the issue's id, as in lth work start 8");
  }

  return issue;
}

export function taskDir(repoId: string, issue: string): string {
  return join(repoStateDir(repoId), "tasks", taskId(issue));
}

/**
 * Whether the task's pull request is merged, as lathe knows it: the task is done and `lth work close`,
 * which refuses a pull request that is not merged, closed it. A task moved to done by hand is not.
 */
export const mergedTask = (dir: string): boolean => doneWith(dir, "closed");

/** Whether the task was given up with lth work drop (#165): done, and nothing merged. */
export const droppedTask = (dir: string): boolean => doneWith(dir, "dropped");

/** Whether the task is done and its log holds the event. */
function doneWith(dir: string, event: string): boolean {
  if (readState(dir)?.state !== "done") return false;

  try {
    return readFileSync(taskFiles(dir).events, "utf8")
      .split("\n")
      .filter(Boolean)
      .some((line) => (JSON.parse(line) as { event?: string }).event === event);
  } catch {
    return false;
  }
}

/** The tasks stacked on `branch`: those whose base it is, read from the tasks' own state files. */
export function tasksOn(repoId: string, branch: string): { dir: string; task: TaskState }[] {
  const tasks = join(repoStateDir(repoId), "tasks");

  if (!existsSync(tasks)) return [];

  const out: { dir: string; task: TaskState }[] = [];

  for (const name of readdirSync(tasks)) {
    try {
      const task = readState(join(tasks, name));

      if (task?.base === branch) out.push({ dir: join(tasks, name), task });
    } catch {
      // A broken state names no base; lth resume <issue> reports it.
    }
  }

  return out;
}

/** The task whose branch is `branch`, read from the tasks' own state files. */
export function taskOfBranch(repoId: string, branch: string): string | undefined {
  const tasks = join(repoStateDir(repoId), "tasks");

  if (!existsSync(tasks)) return undefined;

  for (const name of readdirSync(tasks)) {
    try {
      if (readState(join(tasks, name))?.branch === branch) return name;
    } catch {
      // A broken state names no branch; lth resume <issue> reports it.
    }
  }

  return undefined;
}

export const taskFiles = (dir: string) => ({
  work: join(dir, "work.md"),
  state: join(dir, "state.json"),
  events: join(dir, "events.jsonl"),
});

/** Writes through a temporary file and a rename, so a crash never leaves half a state. */
function writeAtomic(file: string, text: string): void {
  const tmp = `${file}.${process.pid}.tmp`;

  writeFileSync(tmp, text, { mode: 0o600 });
  renameSync(tmp, file);
}

export function readState(dir: string): TaskState | undefined {
  const file = taskFiles(dir).state;

  if (!existsSync(file)) return undefined;

  let value: TaskState;

  try {
    value = JSON.parse(readFileSync(file, "utf8")) as TaskState;
  } catch {
    throw new LthError(`${file} is not valid JSON`, "only lth writes it: restore it from the event log, or start the task again");
  }

  if (!isState(String(value?.state)))
    throw new LthError(`${file} holds an unknown state`, "only lth writes it: restore it from the event log");

  return value;
}

export function appendEvent(dir: string, event: Record<string, unknown>): void {
  appendFileSync(taskFiles(dir).events, JSON.stringify({ at: new Date().toISOString(), ...event }) + "\n", { mode: 0o600 });
}

export function writeState(dir: string, state: TaskState): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeAtomic(taskFiles(dir).state, JSON.stringify(state, null, 2) + "\n");
}

/** Moves a task, validating the move; refused moves name the ones allowed. */
export function moveTask(dir: string, to: string): TaskState {
  const current = readState(dir);

  if (!current) throw new LthError("no such task", "start it with lth work start <issue>");

  refuseHandedOver(current);

  if (!isState(to)) throw new LthError(`unknown state: ${to}`, `use one of: ${STATES.join(", ")}`);

  const allowed = allowedMoves(current.state, current.before);

  if (!allowed.includes(to)) {
    throw new LthError(
      `a task cannot move from ${current.state} to ${to}`,
      allowed.length > 0 ? `from ${current.state} it can move to: ${allowed.join(", ")}` : `${current.state} is final`,
      3,
    );
  }

  const next: TaskState = { ...current, state: to, updatedAt: new Date().toISOString() };

  if (to === "blocked") next.before = current.state;
  else delete next.before;

  // Moving out of blocked keeps the round counts: only an unblock the user approved starts them again (#43).
  writeState(dir, next);
  appendEvent(dir, { event: "moved", from: current.state, to });

  return next;
}

/** A task moved straight to done, outside the usual moves: a split parent closed, or a task dropped (#165). */
export function toDone(dir: string, task: TaskState): TaskState {
  const next: TaskState = { ...task, state: "done", updatedAt: new Date().toISOString() };

  writeState(dir, next);
  appendEvent(dir, { event: "moved", from: task.state, to: "done" });

  return next;
}

export const nextStep = (s: TaskState) =>
  s.handedOver
    ? `nothing here: it was handed over; to build it on this machine again, lth work take ${s.issue}`
    : NEXT[s.state].replaceAll("<issue>", s.issue);

/** The criteria lines of an issue's `## Criteria` (or Spanish `## Criterios`) section, as `- [ ]` lines. */
export function criteriaOf(body: string): string[] {
  const lines = body.split(/\r?\n/);
  const at = lines.findIndex((l) => /^##\s+criteri(a|os)\s*$/i.test(l.trim()));

  if (at < 0) return [];

  const out: string[] = [];
  // The criterion a line may still continue: an empty line, another list item or a heading ends it.
  let open = false;

  for (const line of lines.slice(at + 1)) {
    if (/^#{1,2}\s/.test(line)) break;

    const m = /^\s*[-*]\s+\[[ xX]\]\s+(.*)$/.exec(line);

    if (m) {
      out.push(`- [ ] ${m[1]!.trim()}`);
      open = true;
    } else if (open && line.trim() !== "" && !/^\s*([-*+]|\d+[.)])\s/.test(line) && !/^\s*#{1,6}\s/.test(line)) {
      out[out.length - 1] += ` ${line.trim()}`;
    } else {
      open = false;
    }
  }

  return out;
}

/** The work file's text with its `## Criteria` section holding `criteria` (as `- [ ]` lines) and nothing else. */
export function withCriteria(work: string, criteria: string[]): string {
  const lines = work.split("\n");
  const at = lines.findIndex((l) => /^##\s+criteri(a|os)\s*$/i.test(l.trim()));

  if (at < 0 || criteria.length === 0) return work;

  const next = lines.findIndex((l, i) => i > at && /^##\s/.test(l));
  const end = next < 0 ? lines.length : next;

  return [...lines.slice(0, at + 1), "", ...criteria, "", ...lines.slice(end)].join("\n");
}

/** The work file's section with the evidence a handover brought: shown, never taken as this machine's (ADR 0047). */
export const ELSEWHERE = "Evidence from another machine";

/** The template's own lines, which stand for nothing written yet. */
const PLACEHOLDERS = {
  intent: "<what changes and why, in two lines>",
  criteria: "<- [ ] each acceptance criterion, copied from the issue>",
  evidence: "<per criterion: the command and what it showed, or `not run` and why>",
  next: "<the single next step>",
};

const isPlaceholder = (line: string) => Object.values(PLACEHOLDERS).includes(line.trim());

/** A new task's work file: Markdown with a front matter; the agent edits it from here on. */
export function workTemplate(s: TaskState, criteria: string[]): string {
  return [
    "---",
    `issue: ${JSON.stringify(s.issue)}`,
    `title: ${JSON.stringify(s.title)}`,
    `url: ${JSON.stringify(s.url)}`,
    `branch: ${JSON.stringify(s.branch)}`,
    `base: ${JSON.stringify(s.base)}`,
    "---",
    "",
    `# ${s.issue} ${s.title}`,
    "",
    "## Intent",
    "",
    PLACEHOLDERS.intent,
    "",
    "## Criteria",
    "",
    ...(criteria.length > 0 ? criteria : [PLACEHOLDERS.criteria]),
    "",
    "## Evidence",
    "",
    PLACEHOLDERS.evidence,
    "",
    "## Next",
    "",
    PLACEHOLDERS.next,
    "",
  ].join("\n");
}

/**
 * Which of the work file's lines are `##` headings: a `##` line inside a fenced block (a text to
 * publish, kept in the work file) is not one.
 */
export function headingLines(lines: string[]): boolean[] {
  let fenced = false;

  return lines.map((l) => {
    if (/^\s*(```|~~~)/.test(l)) {
      fenced = !fenced;

      return false;
    }

    return !fenced && /^##\s/.test(l);
  });
}

/** One section of the work file, without its heading. */
export function section(work: string, name: string): string {
  const lines = work.split(/\r?\n/);
  const heading = headingLines(lines);
  const at = lines.findIndex((l, i) => heading[i] && l.trim().toLowerCase() === `## ${name}`.toLowerCase());

  if (at < 0) return "";

  const end = heading.findIndex((h, i) => i > at && h);

  // The template's placeholder lines say nothing yet; any other line is the agent's.
  return lines
    .slice(at + 1, end < 0 ? undefined : end)
    .filter((l) => !isPlaceholder(l))
    .join("\n")
    .trim();
}

/** The branch pattern when the repo sets none (ADR 0011). */
export const BRANCH_PATTERN = "{type}/{ticket}-{slug}";

/** A repo's naming pattern checked: only the fields given, each at most once, and `{ticket}` when required. */
export function checkPattern(key: string, pattern: string, fields: string[], needs?: string): string {
  const used = [...pattern.matchAll(/\{([^}]*)\}/g)].map((m) => m[1]!);
  const unknown = used.filter((f) => !fields.includes(f));
  const hint = `fix it: lth config set ${key} "<pattern>", with ${fields.map((f) => `{${f}}`).join(", ")}`;

  if (unknown.length > 0) throw new LthError(`${key} has an unknown field: {${unknown[0]}}`, hint);

  if (needs && !used.includes(needs)) throw new LthError(`${key} has no {${needs}}`, hint);

  if (/[{}]/.test(pattern.replace(/\{[^{}]*\}/g, ""))) throw new LthError(`${key} has an unclosed brace`, hint);

  return pattern;
}

/**
 * A branch name from the issue: its type from a `type/*` label, its ticket and its title as ASCII words,
 * put together by the repo's pattern (`git.branch`).
 */
export function branchFor(ticket: string, title: string, labels: string[], pattern = BRANCH_PATTERN): string {
  checkPattern("git.branch", pattern, ["type", "ticket", "slug"], "ticket");

  const type = branchType(labels);
  const words = title
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  let slug = "";

  for (const w of words.split("-")) {
    if ((slug ? slug.length + 1 : 0) + w.length > 40) break;

    slug = slug ? `${slug}-${w}` : w;
  }

  const fields: Record<string, string> = { type, ticket, slug: slug || "task" };

  return pattern.replace(/\{(type|ticket|slug)\}/g, (_, f: string) => fields[f]!).replace(/-$/, "");
}

/** Whether a path is a task's state or an event log under lathe's state folder: only lth writes those. */
export function isLthOwned(path: string, cwd: string, env: NodeJS.ProcessEnv = process.env): boolean {
  // Through links and in any letter case: a file system may not tell `State.json` from `state.json`.
  const full = throughLinks(resolve(cwd, path)).toLowerCase();
  const roots = [join(stateHome(env), "lth"), throughLinks(join(stateHome(env), "lth"))].map((r) => r.toLowerCase() + sep);

  if (!roots.some((root) => full.startsWith(root))) return false;

  return /(^|\/)(state\.json|events\.jsonl)$/.test(full);
}

/** A path with its deepest existing folder resolved through links; the rest as written. */
export function throughLinks(path: string): string {
  let dir = path;
  const rest: string[] = [];

  while (!existsSync(dir)) {
    const up = dirname(dir);

    if (up === dir) return path;

    rest.unshift(basename(dir));
    dir = up;
  }

  try {
    return join(realpathSync(dir), ...rest);
  } catch {
    return path;
  }
}
