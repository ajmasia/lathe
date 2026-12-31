/**
 * A window session that ended its turn without waiting is prompted in its own pane (ADR 0035). The agent's hooks say
 * when its turn ends and when the next one starts; the end is kept in the task's folder, outside the repo.
 */
import { spawnSync } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CallEvent } from "./agent/adapter.ts";
import { adapterFor } from "./agent/index.ts";
import { repoIdentity } from "./identity.ts";
import { unread } from "./orchestrate-send.ts";
import { routeNote } from "./route.ts";
import { taskSessionOf } from "./sessions.ts";
import { taskDir } from "./task.ts";
import { recordCall, windowTask } from "./worktree-ask.ts";
import { alive } from "./worktree-proc.ts";
import { isWindows, type Opened, panesOf, windowSession } from "./worktree-window.ts";

const endedFile = (dir: string) => join(dir, "turn-ended.json");

/** Between the text and its Enter: sent at once, the agent's prompt may take both as a paste and submit nothing. */
const ENTER_MS = 300;

/**
 * Records that the turn of the agent session `pid`, in `cwd`, ended, or forgets it as another starts. Only for the
 * window session of the task whose worktree holds `cwd`: any other session there says nothing of it. `call` is the
 * call that says it works, when one does.
 */
export function recordTurn(cwd: string, pid: number, ended: boolean, call: CallEvent = {}): void {
  const dir = windowTask(cwd, pid);

  if (!dir) return;

  recordCall(dir, pid, call);

  if (ended) writeFileSync(endedFile(dir), JSON.stringify({ pid, at: new Date().toISOString() }) + "\n", { mode: 0o600 });
  else forgetTurn(dir);
}

/** The session works again: the end of its last turn no longer counts. */
export const forgetTurn = (dir: string): void => rmSync(endedFile(dir), { force: true });

/** Whether the last turn of the task's window session ended and no other started. */
function turnEnded(dir: string, opened: Opened): boolean {
  try {
    const { pid } = JSON.parse(readFileSync(endedFile(dir), "utf8")) as { pid?: unknown };

    return typeof pid === "number" && alive(pid) && isWindows(pid, opened);
  } catch {
    return false;
  }
}

/**
 * Types the instruction to read the inbox into the task's window session: only into the pane of the process
 * `lth work open` started last, and only once its turn ended. The line is the same every time, never the message's
 * text. Whether it was typed.
 */
export function wakeWindow(issue: string, dir: string): boolean {
  const opened = windowSession(dir);

  if (!opened || !turnEnded(dir, opened)) return false;

  const pane = panesOf(issue)?.find((p) => p.pid === opened.pid && p.pane !== "");

  if (!pane || pane.inMode) return false;

  const line = `A message for this task waits in its inbox: run lth resume ${issue} and go on with it.`;

  if (spawnSync("tmux", ["send-keys", "-t", pane.pane, "-l", "--", line]).status !== 0) return false;

  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ENTER_MS);

  // A turn starts with it: another message sent before the agent says so types nothing more.
  forgetTurn(dir);

  return spawnSync("tmux", ["send-keys", "-t", pane.pane, "Enter"]).status === 0;
}

/**
 * What a turn starting in `cwd` is told when messages wait unread for the task whose worktree it is, whoever opened its
 * session (ADR 0037): how many and how to read them, never their text; nothing is marked read.
 */
export function unreadNote(cwd: string): string | undefined {
  const issue = taskSessionOf(cwd);
  const n = issue === undefined ? 0 : unread(taskDir(repoIdentity(cwd).id, issue)).length;

  return n > 0
    ? `lathe: ${n} message(s) for task #${issue} wait unread in its inbox. Run lth resume ${issue} to read them, and go on with them.`
    : undefined;
}

/**
 * `lth hook prompt-submit`: a turn of the session starts, so its last end no longer counts, and it is told of the
 * messages that wait for it, or of the skill its message asks for (ADR 0041); never stops the turn.
 */
export function runPromptSubmit(agent?: string): never {
  try {
    const adapter = adapterFor(agent);
    const input: unknown = JSON.parse(readFileSync(0, "utf8"));
    const { cwd, prompt } = adapter.promptEvent(input);
    const pid = Number(adapter.agentSession());

    if (cwd && pid > 0) recordTurn(cwd, pid, false, adapter.callEvent(input));

    const note = cwd ? (unreadNote(cwd) ?? routeNote(cwd, prompt)) : undefined;

    if (note) process.stdout.write(adapter.promptAnswer(note));
  } catch {
    // Fail open: the turn starts as usual.
  }

  process.exit(0);
}

/** `lth hook tool-call`: a call the read hook does not judge says its session works; it decides nothing, and says nothing. */
export function runToolCall(agent?: string): never {
  try {
    const adapter = adapterFor(agent);
    const call = adapter.callEvent(JSON.parse(readFileSync(0, "utf8")));
    const pid = Number(adapter.agentSession());

    if (call.cwd && pid > 0) recordTurn(call.cwd, pid, false, call);
  } catch {
    // Fail open: the call goes on as usual.
  }

  process.exit(0);
}
