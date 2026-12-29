import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import type { AgentAdapter } from "./agent/adapter.ts";
import { taskFiles } from "./task.ts";
import { alive, inFolder, membersIn, runsInside, sidOf, startOf } from "./worktree-proc.ts";

/** A session `lth work open` started in a tmux window: its pane's process, and when that started. */
type Opened = { pid: number; started: string };

/** The sessions the task's log says were opened in a window; a line that cannot be read is skipped. */
function openedInWindow(dir: string): Opened[] {
  let log: string;

  try {
    log = readFileSync(taskFiles(dir).events, "utf8");
  } catch {
    return [];
  }

  return log.split("\n").flatMap((line) => {
    try {
      const e = JSON.parse(line) as { event?: string; launcher?: string; pid?: unknown; started?: unknown };

      return e.event === "opened" && e.launcher === "tmux" && Number.isInteger(e.pid) && typeof e.started === "string"
        ? [{ pid: e.pid as number, started: e.started }]
        : [];
    } catch {
      return [];
    }
  });
}

/** Whether the recorded pid was given to another process since: whatever goes by it is not the task's. */
const reused = ({ pid, started }: Opened) => alive(pid) && startOf(pid) !== started;

/** The agent sessions lathe opened in the task's window (#207). */
export interface WindowSessions {
  /** The panes' processes, as recorded; one whose pid another process holds is not among them. */
  panes: number[];
  /** Whether `pid` is one of those sessions or was started by one, even once orphaned. */
  has(pid: number): boolean;
}

/**
 * The window sessions of a task, read before its window is closed: once a session has ended, only what was read
 * tells what it left behind. One lth itself runs in is left out: it is never waited for nor stopped.
 */
export function windowSessions(dir: string, worktree: string, agent: AgentAdapter): WindowSessions {
  const opened = openedInWindow(dir).filter((o) => !reused(o) && !runsInside(o.pid));
  const inSession = (pid: number, o: Opened) => pid === o.pid || sidOf(pid) === o.pid;
  const running = membersIn(undefined, worktree);
  // The agent may be the pane's process or, under a shell that stays, one of its session's.
  const known = opened.map((o) => ({ o, agents: new Set([o.pid, ...running.filter((pid) => inSession(pid, o))].map(String)) }));

  return {
    panes: opened.map((o) => o.pid),
    has: (pid) => known.some(({ o, agents }) => !reused(o) && (inSession(pid, o) || agents.has(agent.agentSession(pid) ?? ""))),
  };
}

/** A window left whole: opened before lathe recorded its process, nothing says which of its panes is the task's. */
export const UNKNOWN_PANES = "left: more than one pane, none known as the task's";

/** How long a session is given to end once its window is closed: it saves its conversation and stops its servers. */
const endMs = () => Number(process.env.LTH_END_MS) || 10_000;

/** Waits for the task's window sessions, and what they started, to end; it stops nothing. */
export function waitSessions(sessions: WindowSessions, worktree: string): void {
  const until = Date.now() + endMs();
  // Without /proc only the panes' own processes can be followed.
  const running = () => sessions.panes.some((pid) => alive(pid) && sessions.has(pid)) || membersIn(undefined, worktree).some(sessions.has);

  while (sessions.panes.length > 0 && running() && Date.now() < until) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
}

/** The task's tmux windows: named `lth-<issue>`, with any of their panes in its worktree; none when tmux does not answer. */
export const taskWindows = (issue: string, worktree: string): string[] => windowsOf(issue, worktree) ?? [];

/** As `taskWindows`, but undefined when tmux does not answer: no window found is not the same as no window (#210). */
export function windowsOf(issue: string, worktree: string): string[] | undefined {
  const panes = panesOf(issue);

  return panes && [...new Set(panes.filter((p) => paneIn(p, worktree)).map((p) => p.window))];
}

/** `inMode`: the user scrolls or copies in it, and tmux takes the keys. */
type Pane = { window: string; path: string; pane: string; pid: number; inMode: boolean };

/** Whether a pane's folder is in the worktree; one tmux cannot say (another user's process) is not. */
const paneIn = (p: Pane, worktree: string) => p.path !== "" && inFolder(p.path, worktree);

/** Every pane of the windows named `lth-<issue>`, wherever its folder is, said or not; undefined when tmux does not answer. */
function panesOf(issue: string): Pane[] | undefined {
  const list = spawnSync(
    "tmux",
    ["list-panes", "-a", "-F", "#{window_id}\t#{window_name}\t#{pane_current_path}\t#{pane_id}\t#{pane_pid}\t#{pane_in_mode}"],
    {
      encoding: "utf8",
    },
  );

  // No server running: no window can be open. Any other failure says nothing about the window.
  if (list.status !== 0 && /no server running|error connecting to .*\(No such file or directory\)/.test(list.stderr ?? "")) return [];

  if (list.status !== 0 || typeof list.stdout !== "string") return undefined;

  return list.stdout
    .split("\n")
    .map((l) => l.split("\t"))
    .filter(([id, name]) => id && name === `lth-${issue}`)
    .map(([id, , path, pane, pid, mode]) => ({
      window: id!,
      path: path ?? "",
      pane: pane ?? "",
      pid: Number(pid),
      inMode: Number(mode) > 0,
    }));
}

/** Between the text and its Enter: sent at once, the agent's prompt may take both as a paste and submit nothing. */
const ENTER_MS = 300;

/**
 * Types the instruction to read the inbox into the task's session, idle at its prompt (ADR 0034): only into the pane
 * of the process `lth work open` started last, and only when the agent says every session in it is idle. The line is
 * the same every time, never the message's text. Whether it was typed.
 */
export function wakeWindow(issue: string, worktree: string, dir: string, agent: AgentAdapter): boolean {
  const opened = openedInWindow(dir).at(-1);

  if (!opened || !alive(opened.pid) || reused(opened)) return false;

  const pane = panesOf(issue)?.find((p) => p.pid === opened.pid && p.pane !== "");

  if (!pane || pane.inMode) return false;

  // The agent may be the pane's process or, under a shell that stays, one of its session's.
  const said = [opened.pid, ...membersIn(undefined, worktree).filter((pid) => pid !== opened.pid && sidOf(pid) === opened.pid)]
    .map((pid) => agent.sessionIdle(pid))
    .filter((idle) => idle !== undefined);

  if (said.length === 0 || said.includes(false)) return false;

  const line = `A message for this task waits in its inbox: run lth resume ${issue} and go on with it.`;

  if (spawnSync("tmux", ["send-keys", "-t", pane.pane, "-l", "--", line]).status !== 0) return false;

  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ENTER_MS);

  return spawnSync("tmux", ["send-keys", "-t", pane.pane, "Enter"]).status === 0;
}

/**
 * Closes the tmux window `lth-<issue>` of the tmux server lth talks to, when its folder is still the
 * task's worktree or the task's session runs in it. A window renamed, moved to another folder or on another
 * server is left alone, and so is the window lth itself runs in. With the task's sessions known, only their panes
 * are closed: one the user opened next to them is left. A task opened before lathe recorded them has its window
 * closed when it has a single pane: with more, nothing says which is the user's, and it is left for them to close.
 */
export function closeWindow(
  issue: string,
  worktree: string,
  dir: string,
  sessions: WindowSessions,
): "closed" | "none" | "left: lth runs in it" | "left: other panes in it" | typeof UNKNOWN_PANES {
  const panes = panesOf(issue) ?? [];
  const mine = [...new Set(panes.filter((p) => paneIn(p, worktree) || sessions.panes.includes(p.pid)).map((p) => p.window))];

  if (mine.length === 0) return "none";

  const own = process.env.TMUX_PANE
    ? spawnSync("tmux", ["display-message", "-p", "-t", process.env.TMUX_PANE, "#{window_id}"], { encoding: "utf8" }).stdout?.trim()
    : undefined;

  if (mine.includes(own ?? "")) return "left: lth runs in it";

  const recorded = openedInWindow(dir).length > 0;
  let others = false;

  for (const id of mine) {
    const inWindow = panes.filter((p) => p.window === id);
    const task = inWindow.filter((p) => sessions.panes.includes(p.pid));

    if (recorded ? task.length > 0 && task.length === inWindow.length : inWindow.length === 1) {
      spawnSync("tmux", ["kill-window", "-t", id]);
      continue;
    }

    others = true;

    for (const p of task) spawnSync("tmux", ["kill-pane", "-t", p.pane]);
  }

  if (others) return recorded ? "left: other panes in it" : UNKNOWN_PANES;

  return "closed";
}
