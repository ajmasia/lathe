/**
 * Holding an automatic compaction while a task is building (#242, ADR 0032). The hold is kept in the task's state,
 * outside the repo (ADR 0002), asked about once per task where the user is attached, never in a task session, and
 * cleared once the session compacts. Every step fails open: the caller lets the compaction go ahead on any error.
 */
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { adapterFor } from "./agent/index.ts";
import { holdPolicy, holds, type Mode } from "./compact.ts";
import { git } from "./git.ts";
import { repoIdentity } from "./identity.ts";
import { taskSessionOf } from "./sessions.ts";
import { listTasks } from "./worktree.ts";
import { recordTurn } from "./worktree-wake.ts";
import { appendEvent, readState, taskDir, taskOfBranch } from "./task.ts";

/** A held compaction, as the task's state keeps it. */
export interface Held {
  mode: Mode;
  since: string;
  tokens: number;
  holdMax: number;
  session?: string;
}

/** What the agent says of a compaction about to start, in lathe's words. */
export interface CompactEvent {
  cwd: string;
  auto: boolean;
  tokens?: number;
  session?: string;
}

const heldFile = (dir: string) => join(dir, "compact-held.json");
/** The user was asked once for this task: kept when the hold goes, so a later hold never asks again. */
const askedFile = (dir: string) => join(dir, "compact-asked");

/** The task of the branch checked out in `cwd`, and its folder. */
function taskHere(cwd: string): { id: string; dir: string; state: string } | undefined {
  const branch = git(cwd, "symbolic-ref", "--quiet", "--short", "HEAD").out;
  const repoId = repoIdentity(cwd).id;
  const id = branch ? taskOfBranch(repoId, branch) : undefined;

  if (!id) return undefined;

  const dir = taskDir(repoId, id);
  const state = readState(dir);

  return state ? { id, dir, state: state.state } : undefined;
}

/** The compaction held for the task in `dir`, if any. */
export function heldOf(dir: string): Held | undefined {
  try {
    return existsSync(heldFile(dir)) ? (JSON.parse(readFileSync(heldFile(dir), "utf8")) as Held) : undefined;
  } catch {
    return undefined;
  }
}

const writeHeld = (dir: string, held: Held) => writeFileSync(heldFile(dir), JSON.stringify(held) + "\n", { mode: 0o600 });

/**
 * Decides a compaction about to start: the message to give when it is held, recorded in the task's state, or
 * undefined to let it go ahead. In a task session nobody is attached to, `ask` holds without asking.
 */
export function holdCompaction(event: CompactEvent): string | undefined {
  const task = taskHere(event.cwd);

  if (!task) return undefined;

  const policy = holdPolicy(event.cwd);
  const building = task.state === "building";

  if (!holds({ auto: event.auto, building, mode: policy.mode, tokens: event.tokens, holdMax: policy.holdMax })) return undefined;

  const mode: Mode = policy.mode === "ask" && taskSessionOf(event.cwd) === task.id ? "defer" : policy.mode;
  const before = heldOf(task.dir);
  const tokens = event.tokens!;

  writeHeld(task.dir, {
    mode,
    since: before?.since ?? new Date().toISOString(),
    tokens,
    holdMax: policy.holdMax,
    ...(event.session ? { session: event.session } : {}),
  });

  if (!before) appendEvent(task.dir, { event: "compaction-held", mode, tokens, holdMax: policy.holdMax });

  return `lathe held the automatic compaction: task #${task.id} is building (compact.mid_task ${mode}, context ${tokens} of ${policy.holdMax} tokens before it compacts anyway). /compact compacts now.`;
}

/**
 * The question to put to the user once, when a compaction held with `ask` waits in this session: compact now or after
 * the task. Marked asked before it is given, so a second stop never asks again.
 */
export function askOnce(cwd: string, session?: string): string | undefined {
  const task = taskHere(cwd);
  const held = task && heldOf(task.dir);

  if (!task || !held || task.state !== "building" || held.mode !== "ask" || existsSync(askedFile(task.dir))) return undefined;

  if (held.session && session && held.session !== session) return undefined;

  writeFileSync(askedFile(task.dir), new Date().toISOString() + "\n", { mode: 0o600 });

  return `lathe held an automatic compaction while task #${task.id} is building (context ${held.tokens} of ${held.holdMax} tokens). Ask the user once, in a short question, whether to compact now (they run /compact) or after the task; it compacts anyway past ${held.holdMax} tokens. Then go on with the task.`;
}

/**
 * Forgets the hold once the session compacted: the hold of the task checked out in `cwd`, and any open task's hold
 * made in this `session`, wherever it compacts (the deliver skill suggests /compact off the task's branch).
 */
export function clearHold(cwd: string, session?: string): void {
  const task = taskHere(cwd);

  if (task) rmSync(heldFile(task.dir), { force: true });

  if (!session) return;

  for (const { dir } of listTasks(repoIdentity(cwd).id)) if (heldOf(dir)?.session === session) rmSync(heldFile(dir), { force: true });
}

/** `lth hook pre-compact`: holds an automatic compaction mid-task, or lets it go; any failure lets it go. */
export function runPreCompact(agent?: string): never {
  try {
    const adapter = adapterFor(agent);
    const message = holdCompaction(adapter.compactEvent(JSON.parse(readFileSync(0, "utf8"))));

    if (message) {
      const answer = adapter.holdAnswer(message);

      if (answer.stdout) process.stdout.write(answer.stdout);

      if (answer.stderr) process.stderr.write(answer.stderr + "\n");

      process.exit(answer.code);
    }
  } catch {
    // Fail open: the compaction goes ahead.
  }

  process.exit(0);
}

/** `lth hook stop`: keeps the turn going once to ask about a held compaction, or records its end (ADR 0035); never twice, never on a failure. */
export function runStop(agent?: string): never {
  try {
    const adapter = adapterFor(agent);
    const input: unknown = JSON.parse(readFileSync(0, "utf8"));
    const event = adapter.stopEvent(input);
    const reason = event.cwd && !event.active ? askOnce(event.cwd, event.session) : undefined;

    const pid = Number(adapter.agentSession());

    if (reason) process.stdout.write(adapter.stopAnswer(reason));
    else if (event.cwd && pid > 0) recordTurn(event.cwd, pid, true, adapter.callEvent(input));
  } catch {
    // Fail open: the turn ends as usual.
  }

  process.exit(0);
}
