import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AgentAdapter } from "./agent/adapter.ts";
import { adapterFor } from "./agent/index.ts";
import { getValue, readRepoConfig, readUserConfig } from "./config.ts";
import { git, mainWorktree } from "./git.ts";
import { downBeforeRemoval } from "./env-settings.ts";
import { LthError } from "./output.ts";
import { worktreeDir, repoStateDir } from "./paths.ts";
import { appendEvent, readState, refuseHandedOver, taskDir, taskFiles, writeState, type TaskState } from "./task.ts";
import { alive, inFolder, isLthOrAncestor, membersIn, procStat, runsInside, signal, startOf, waitEnded } from "./worktree-proc.ts";
import { type Left, leaveExternal } from "./worktree-external.ts";
import { closeWindow, UNKNOWN_PANES, waitSessions, windowSessions, type WindowSessions } from "./worktree-window.ts";

/** At most this many tasks with a worktree at once, unless the repo's config says otherwise (ADR 0007). */
const DEFAULT_MAX = 3;

/** Every task of the repo, with its folder; a broken one is left out. */
export function listTasks(repoId: string): { dir: string; task: TaskState }[] {
  const tasks = join(repoStateDir(repoId), "tasks");

  if (!existsSync(tasks)) return [];

  return readdirSync(tasks).flatMap((name) => {
    try {
      const task = readState(join(tasks, name));

      return task ? [{ dir: join(tasks, name), task }] : [];
    } catch {
      return [];
    }
  });
}

const config = (repoId: string, key: string): unknown => getValue(readRepoConfig(repoId), key);

/** The open tasks that hold a worktree. */
const withWorktree = (repoId: string) =>
  listTasks(repoId).filter(({ task }) => task.state !== "done" && task.worktree && existsSync(task.worktree));

/** The other task, done or not, that still has recorded the worktree `cwd` is in: a done one holds it until `lth work done`. */
export const holderOf = (repoId: string, issue: string, cwd: string): TaskState | undefined =>
  listTasks(repoId).find(({ task }) => task.issue !== issue && task.worktree !== undefined && inFolder(cwd, task.worktree))?.task;

/** Refuses a new worktree past the repo's limit, naming the tasks that hold one. */
export function checkLimit(repoId: string): void {
  const raw = config(repoId, "tasks.max");
  const max = typeof raw === "string" && /^[1-9]\d*$/.test(raw) ? Number(raw) : DEFAULT_MAX;
  const open = withWorktree(repoId);

  if (open.length >= max) {
    throw new LthError(
      `${open.length} tasks already have a worktree (the limit is ${max}): ${open.map(({ task }) => task.issue).join(", ")}`,
      "finish one and remove its worktree with lth work done <issue>, or raise it: lth config set tasks.max <n>",
      3,
    );
  }
}

/** The open tasks whose issue shares an `area/*` label with these: they may touch the same code. */
export function overlaps(repoId: string, issue: string, areas: string[]): string[] {
  return listTasks(repoId)
    .filter(({ task }) => task.issue !== issue && task.state !== "done" && (task.areas ?? []).some((a) => areas.includes(a)))
    .map(({ task }) => task.issue);
}

/**
 * Asks a process of its own whether something on this machine already listens on the port, on IPv4's loopback or
 * IPv6's (a dev server on `localhost` may take either): it exits 1 only when one of them is in use, because it cannot be
 * bound there, or because something answers there (a server on every address, which macOS lets a loopback bind share).
 */
const LISTENS = `const net = require("node:net");
const port = Number(process.argv[1]);
const bound = (host) =>
  new Promise((done) => {
    const s = net.createServer();
    s.once("error", (e) => done(e.code === "EADDRINUSE"));
    s.listen(port, host, () => s.close(() => done(false)));
  });
const answers = (host) =>
  new Promise((done) => {
    const c = net.connect({ port, host, timeout: 500 });
    const end = (yes) => { c.destroy(); done(yes); };
    c.once("connect", () => end(true));
    c.once("error", () => end(false));
    c.once("timeout", () => end(false));
  });
const hosts = ["127.0.0.1", "::1"];
// One after the other: a connection made while the probe's own listener is up would reach it.
(async () => {
  for (const ask of [answers, bound]) for (const host of hosts) if (await ask(host)) process.exit(1);
  process.exit(0);
})();`;

/** Only a port seen in use counts: one that cannot be tried here (no IPv6, no right to bind, a probe that fails) does not. */
const listens = (port: number) => spawnSync(process.execPath, ["-e", LISTENS, String(port)], { timeout: 5000 }).status === 1;

/** How many ports after `worktree.port_base` are tried at most. */
const PORTS_TRIED = 1000;

/**
 * The first free port after `worktree.port_base` (#288): one no other open task holds, with a worktree or not, and
 * nothing on this machine listens on; undefined when the repo sets none.
 */
export function pickPort(repoId: string): number | undefined {
  const raw = config(repoId, "worktree.port_base");

  if (typeof raw !== "string" || !/^\d+$/.test(raw)) return undefined;

  const taken = new Set(
    listTasks(repoId)
      .filter(({ task }) => task.state !== "done")
      .map(({ task }) => task.port),
  );

  for (let port = Number(raw) + 1; port <= Math.min(65535, Number(raw) + PORTS_TRIED); port++)
    if (!taken.has(port) && !listens(port)) return port;

  return undefined;
}

/** The task's worktree, created outside the repo on its branch: from the base the first time, as it is after. */
export function addWorktree(cwd: string, repoId: string, branch: string, from: string): string {
  const path = worktreeDir(repoId, branch);

  if (existsSync(path)) return path;

  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });

  // A worktree folder deleted by hand stays registered in git until pruned, and blocks a new one there.
  git(cwd, "worktree", "prune");

  const exists = git(cwd, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`).ok;
  const r = exists
    ? git(cwd, "worktree", "add", "--quiet", path, branch)
    : git(cwd, "worktree", "add", "--quiet", "--no-track", "-b", branch, path, from);

  if (!r.ok && /already (used by|checked out at) worktree/.test(r.err)) {
    throw new LthError(
      `${branch} is checked out in another worktree (${r.err.split("\n")[0]})`,
      `switch that checkout off ${branch} first (commit or stash its work: it does not move), then lth work start again with --worktree`,
      3,
    );
  }

  if (!r.ok)
    throw new LthError(`cannot create the worktree for ${branch}: ${r.err.split("\n")[0]}`, "fix what git says, then lth work start again");

  return path;
}

const shellWord = (s: string) => (/^[A-Za-z0-9_./:=@%+-]+$/.test(s) ? s : `'${s.replaceAll("'", "'\\''")}'`);

/** What `session.launcher` may be. */
const LAUNCHERS = ["subagent", "tmux", "print", "background"] as const;

/** `external`: another tool runs the session, and lathe only gives it the text to start with (ADR 0036). */
export type Launcher = (typeof LAUNCHERS)[number] | "external";

export const isLauncher = (name: string): name is Launcher => name === "external" || (LAUNCHERS as readonly string[]).includes(name);

/** Whether lth runs inside tmux, with a tmux that answers. */
function insideTmux(): boolean {
  return Boolean(process.env.TMUX) && spawnSync("tmux", ["-V"]).status === 0;
}

/**
 * `session.launcher` as the user set it; unset, each task in a session of its own (ADR 0020): a tmux window
 * inside tmux, a background session outside it.
 */
function settingLauncher(): Launcher {
  const raw = getValue(readUserConfig(), "session.launcher") ?? (insideTmux() ? "tmux" : "background");

  if (typeof raw !== "string" || !(LAUNCHERS as readonly string[]).includes(raw))
    throw new LthError(
      `session.launcher is ${String(raw)}, not a launcher`,
      "set it to subagent, tmux, background or print: lth config --user set session.launcher <launcher>",
      3,
    );

  return raw as Launcher;
}

/**
 * The launcher when none is given: `session.launcher` in the user's settings, by default a tmux window
 * inside tmux and a background session outside it (ADR 0020). tmux set by the user opens a window only
 * inside tmux; outside it, the command is printed, as with `print`.
 */
function defaultLauncher(): Launcher {
  const raw = settingLauncher();

  if (raw !== "tmux") return raw;

  return insideTmux() ? "tmux" : "print";
}

/**
 * The permission mode a background session runs with: `session.permissions` in the user's settings,
 * one word the agent's adapter turns into its own option, `auto` when unset (ADR 0018).
 */
export function sessionPermissions(): { mode: string; set: boolean } {
  const raw = getValue(readUserConfig(), "session.permissions");

  if (raw === undefined || raw === null) return { mode: "auto", set: false };

  if (typeof raw !== "string" || !/^[A-Za-z][\w-]*$/.test(raw))
    throw new LthError(
      `session.permissions is ${JSON.stringify(raw)}, not a permission mode`,
      "set it to one of the agent's modes, such as auto: lth config --user set session.permissions <mode>",
      3,
    );

  return { mode: raw, set: true };
}

/** For lth doctor: the permission mode a background session runs with, a warning while none is set. */
export function sessionNote(): { name: string; ok: boolean; detail: string } {
  const name = "task sessions";

  try {
    const launcher = settingLauncher();

    // Printed, the command is the user's to run as they choose.
    if (launcher === "print") return { name, ok: true, detail: "printed for the user to run" };

    // A subagent runs with the orchestrating session's own permissions.
    if (launcher === "subagent") return { name, ok: true, detail: "subagents of the orchestrating session, with its permissions" };

    const { mode, set } = sessionPermissions();
    const where = launcher === "background" ? "in the background" : "in a tmux window";

    return set
      ? { name, ok: true, detail: `${where}, with the permission mode ${mode}` }
      : {
          name,
          ok: false,
          detail: `${where}, with the permission mode ${mode}, as no mode is set: lth config --user set session.permissions <mode>`,
        };
  } catch (e) {
    return { name, ok: false, detail: e instanceof LthError ? `${e.message}: ${e.hint}` : String(e) };
  }
}

/**
 * Starts the agent in the task's worktree with the adapter's task message first, through a
 * swappable launcher (ADR 0007): a new tmux window when inside tmux, else the command printed; or a
 * session with no one attached, its output kept with the task.
 */
export function openTask(
  adapter: AgentAdapter,
  repoId: string,
  issue: string,
  chosen?: Launcher,
): { launcher: Launcher; command?: string; log?: string; brief?: string; prompt?: string; worktree?: string } {
  const dir = taskDir(repoId, issue);
  const task = readState(dir);

  if (!task) throw new LthError(`no task for ${issue}`, `start it with lth work start ${issue} --worktree`, 3);

  refuseHandedOver(task);

  if (!task.worktree || !existsSync(task.worktree)) {
    throw new LthError(`task ${issue} has no worktree`, `start it in one: lth work start ${issue} --worktree`, 3);
  }

  const launcher: Launcher = chosen ?? (task.external ? "external" : defaultLauncher());

  if (launcher === "external") {
    appendEvent(dir, { event: "opened", launcher });

    return { launcher, prompt: adapter.taskPrompt(issue, task.port), worktree: task.worktree };
  }

  // Two sessions would work in one checkout, and lathe's would be left running there by lth work done.
  if (task.external)
    throw new LthError(
      `another tool made the worktree of task ${issue} and runs its session: lathe opens none there`,
      `lth work open ${issue} --launcher external gives the text to start it with in the tool`,
      3,
    );

  // A subagent is started by the orchestrating session itself, as only the agent's own session can: lth
  // gives it its brief and records the opening (ADR 0019).
  if (launcher === "subagent") {
    const lth = [process.execPath, process.argv[1] ?? "lth"].map(shellWord).join(" ");
    const brief = adapter.subagentBrief({ issue, worktree: task.worktree, lth, ...(task.port ? { port: task.port } : {}) });

    appendEvent(dir, { event: "opened", launcher });

    return { launcher, brief, worktree: task.worktree };
  }

  const prompt = adapter.taskPrompt(issue);
  const env = task.port ? { PORT: String(task.port) } : {};
  // Watched or not, a task's session asks the user nothing (ADR 0018): tmux runs it with the same mode.
  const session = adapter.sessionCommand({ prompt, ...(launcher === "tmux" ? { permissions: sessionPermissions().mode } : {}) });
  const line = [...Object.entries(env).map(([k, v]) => `${k}=${v}`), ...session].map(shellWord).join(" ");

  if (launcher === "print") {
    // The user runs it, in a terminal: recorded so its session knows how to hand over.
    appendEvent(dir, { event: "opened", launcher });

    return { launcher, command: `cd ${shellWord(task.worktree)} && ${line}` };
  }

  if (launcher === "tmux") {
    const args = [
      "new-window",
      // Detached: the user stays in the window they are in, the orchestrating session's.
      "-d",
      "-c",
      task.worktree,
      "-n",
      `lth-${issue}`,
      ...Object.entries(env).flatMap(([k, v]) => ["-e", `${k}=${v}`]),
      // It answers with the pane's process: the session, which lth work done tells from any other by it (#207).
      "-P",
      "-F",
      "#{pane_pid}",
      session.map(shellWord).join(" "),
    ];
    const r = spawnSync("tmux", args, { encoding: "utf8" });

    if (r.status !== 0)
      throw new LthError(
        `tmux did not open a window: ${(r.stderr || "").trim()}`,
        "open it yourself: lth work open " + issue + " --launcher print",
      );

    const pid = /^\d+$/.test(r.stdout.trim()) ? Number(r.stdout.trim()) : undefined;
    const started = pid === undefined ? undefined : startOf(pid);

    appendEvent(dir, { event: "opened", launcher, ...(started === undefined ? {} : { pid, started }) });

    return { launcher, command: `tmux ${args.map(shellWord).join(" ")}` };
  }

  // This task's own session, opened before and leaving a conversation in the worktree, is continued so it
  // keeps its context (ADR 0018); one left in the same path by an earlier start of the issue is not.
  const events = taskFiles(dir).events;
  const openedBefore =
    existsSync(events) &&
    readFileSync(events, "utf8")
      .split("\n")
      .some((l) => l.includes('"event":"opened"'));
  const before = openedBefore && adapter.canContinue(task.worktree);
  const background = adapter.backgroundCommand({ prompt, permissions: sessionPermissions().mode, ...(before ? { resume: true } : {}) });
  const log = join(dir, "session.log");
  const fd = openSync(log, "a", 0o600);
  const child = spawn(background[0]!, background.slice(1), {
    cwd: task.worktree,
    env: { ...process.env, ...env },
    detached: true,
    stdio: ["ignore", fd, fd],
  });

  // A command that cannot start has no pid, and its error would come after lth has answered: said here, not thrown again.
  child.once("error", () => {});

  if (child.pid === undefined)
    throw new LthError(`${background[0]} could not be started`, `check that ${background[0]} is on PATH, then open the task again`);

  child.unref();
  appendEvent(dir, { event: "opened", launcher, pid: child.pid, started: startOf(child.pid) });

  return { launcher, command: background.map(shellWord).join(" "), log };
}

/** Removes a done task's worktree; one with changes not committed is left, and said so. One another tool made is only let go. */
export function removeWorktree(
  cwd: string,
  repoId: string,
  issue: string,
  agent: AgentAdapter = adapterFor(),
  stop = false,
  deleteBranch = true,
): { removed: string; branch: "deleted" | "kept"; session: string; window: string; processes: string } | Left {
  const dir = taskDir(repoId, issue);
  const task = readState(dir);

  if (!task) throw new LthError(`no task for ${issue}`, "lth status lists the tasks", 3);

  if (task.state !== "done") throw new LthError(`task ${issue} is ${task.state}, not done`, `close it first: lth work close ${issue}`, 3);

  // Even with --stop, and whether or not the tool removed it already.
  if (task.external && task.worktree) return leaveExternal(dir, task, task.worktree);

  if (!task.worktree || !existsSync(task.worktree)) throw new LthError(`task ${issue} has no worktree`, "nothing to remove", 3);

  const path = task.worktree;
  const guest = listTasks(repoId).find(
    (o) => o.task.issue !== issue && o.task.external && o.task.worktree && inFolder(o.task.worktree, path),
  );

  // Checked before anything is stopped: another task works there as in a worktree lathe never removes (ADR 0036).
  if (guest)
    throw new LthError(
      `task ${guest.task.issue} holds the worktree of ${issue} as external, so it is not removed: ${path}`,
      `finish task ${guest.task.issue} and let go of it with lth work done ${guest.task.issue}, then lth work done ${issue}`,
      3,
    );

  const dirty = git(task.worktree, "status", "--porcelain");

  if (!dirty.ok || dirty.out !== "") {
    throw new LthError(
      `the worktree of ${issue} has changes not committed`,
      `look at them in ${task.worktree}; commit or drop them, then lth work done ${issue}`,
      3,
    );
  }

  // Before anything else is stopped: a failed env.down leaves the task as it was.
  const environment = downBeforeRemoval(dir, task.worktree, task);

  // What `lth work open` started there goes first: nothing is left running in a folder that is gone.
  const { session, stopped } = stopSession(dir, task.worktree);
  const sessions = windowSessions(dir, task.worktree, agent);
  const window = closeWindow(issue, task.worktree, dir, sessions);

  // Closing a window only signals its session, which ends a moment later. With --stop and no window to close, there
  // is nothing to wait for: what still runs is stopped.
  if (!stop || window !== "none") waitSessions(sessions, task.worktree);

  const left = leftInside(task.worktree, agent, stop, sessions);

  // Recorded now: a removal that fails next still leaves what was stopped in the task's log.
  appendEvent(dir, {
    event: "session-closed",
    session,
    window,
    processes: left.processes,
    ...(stopped.length > 0 ? { stopped } : {}),
    ...(environment ? { environment: "stopped" } : {}),
    ...(left.stopped.length > 0 ? { left: left.stopped } : {}),
  });

  // Nothing is removed from under what still runs there: it is named, and only the user stops what is not this session's.
  const still = `${left.running.length} process(es) still run in the worktree of ${issue}: ${left.running.map((r) => `${r.pid} ${r.command}${r.task ? " (the task's window session)" : ""}`).join("; ")}`;

  // A window left whole has a pane in the worktree, even where its processes cannot be checked.
  if (window === UNKNOWN_PANES) {
    const name = `lth-${issue}`;

    throw new LthError(
      `the tmux window ${name} has more than one pane and was opened before lathe recorded its session, so it is left open${left.running.length > 0 ? `; ${still}` : ""}`,
      `the user looks at its panes: close the tmux window ${name}, then lth work done ${issue} again`,
      3,
      { window: name, running: left.running, processes: left.processes },
    );
  }

  if (left.running.length > 0)
    throw new LthError(still, leftHint(issue, left.running, stop), 3, { running: left.running, processes: left.processes });

  // From the repo's own checkout: run from inside the worktree, removing it would leave no folder to run in.
  const main = mainWorktree(cwd) ?? cwd;
  const r = git(main, "worktree", "remove", task.worktree);

  if (!r.ok)
    throw new LthError(`git could not remove the worktree: ${r.err.split("\n")[0]}`, "fix what git says, then lth work done again");

  // Deleted only when merged into what git can see; a branch with work not merged stays.
  const branch = deleteBranch && git(main, "branch", "-d", task.branch).ok ? "deleted" : "kept";

  // The state forgets the worktree: starting the task again must not build it anew.
  const rest: TaskState = { ...task };

  delete rest.worktree;
  writeState(dir, rest);
  appendEvent(dir, { event: "worktree-removed", path: task.worktree, branch, session, window });

  return { removed: task.worktree, branch, session, window, processes: left.processes };
}

type SessionEnd = "stopped" | "not running" | "none" | "not the task's" | "left: lth runs in it";

/** What a recorded session came to, and the pids of the members of its group stopped after its leader had ended. */
type Stop = { end: SessionEnd; stopped: number[]; unchecked?: boolean };

/**
 * Stops every background session `lth work open` recorded for the task that still runs, each with its
 * whole group. Where the system says a process's folder (Linux), one that runs elsewhere is not the
 * task's (its pid was reused) and is left alone; so is a session lth itself runs in. A session whose
 * leader has ended leaves the members of its group that still run in the worktree stopped too.
 */
function stopSession(dir: string, worktree: string): { session: string; stopped: number[] } {
  let log: string;

  try {
    log = readFileSync(taskFiles(dir).events, "utf8");
  } catch {
    return { session: "none", stopped: [] };
  }

  const pids = new Set<number>();

  // A line that cannot be read is skipped, never the whole log.
  for (const line of log.split("\n").filter(Boolean)) {
    try {
      const e = JSON.parse(line) as { event?: string; launcher?: string; pid?: unknown };

      if (e.event === "opened" && e.launcher === "background" && Number.isInteger(e.pid)) pids.add(e.pid as number);
    } catch {
      continue;
    }
  }

  if (pids.size === 0) return { session: "none", stopped: [] };

  const stops = [...pids].map((pid) => stopOne(pid, worktree));
  const ends = stops.map((s) => s.end);
  const stopped = stops.flatMap((s) => s.stopped);

  // What the user most needs to hear first: one left running beats one stopped.
  const end = (["left: lth runs in it", "stopped", "not the task's", "not running"] as const).find((e) => ends.includes(e)) ?? "none";

  if (stopped.length > 0) return { session: `${end}; stopped ${stopped.length} left in its group`, stopped };

  if (stops.some((s) => s.unchecked)) return { session: `${end}; members: not checked on ${process.platform}`, stopped };

  return { session: end, stopped };
}

function stopOne(pid: number, worktree: string): Stop {
  if (!alive(pid)) return stopMembers(pid, worktree);

  if (existsSync("/proc/self")) {
    let folder: string;

    try {
      folder = readlinkSync(`/proc/${pid}/cwd`);
    } catch {
      return alive(pid) ? { end: "not the task's", stopped: [] } : stopMembers(pid, worktree);
    }

    if (!inFolder(folder, worktree)) return { end: "not the task's", stopped: [] };
  }

  if (runsInside(pid)) return { end: "left: lth runs in it", stopped: [] };

  signal(pid, "SIGTERM", true);
  waitEnded([pid]);

  // The launcher started it detached, so its pid is its group's: what it started and survived SIGTERM goes too.
  signal(pid, "SIGKILL", true);

  return { end: "stopped", stopped: [] };
}

/**
 * A session whose leader has ended: the members of its group (its pid, as it was started detached) that
 * still run inside the worktree are stopped, SIGTERM then SIGKILL; one elsewhere is left. Only Linux says
 * a process's group and folder from /proc: elsewhere the members are not checked, and that is said.
 */
function stopMembers(pgrp: number, worktree: string): Stop {
  if (!existsSync("/proc/self")) return { end: "not running", stopped: [], unchecked: true };

  if (procStat(process.pid)?.pgrp === pgrp) return { end: "left: lth runs in it", stopped: [] };

  const members = membersIn(pgrp, worktree);

  if (members.length === 0) return { end: "not running", stopped: [] };

  // lth started by a member, even in a group of its own: the group is left, as for a leader that runs.
  if (members.some(runsInside)) return { end: "left: lth runs in it", stopped: [] };

  for (const m of members) signal(m, "SIGTERM");

  waitEnded(members);

  // Looked up again: a pid that left the group or the worktree during the wait (or was given to another process) is left.
  const still = membersIn(pgrp, worktree);

  for (const m of members) if (still.includes(m)) signal(m, "SIGKILL");

  waitEnded(still.filter((m) => members.includes(m)));

  const stopped = members.filter((m) => !alive(m));

  return { end: "not running", stopped };
}

/** What to do about the processes left in a worktree: the task's window session and this session's with --stop, any other by the user. */
export function leftHint(issue: string, running: { pid: number; ours: boolean; task?: boolean }[], stop: boolean): string {
  const task = running.filter((r) => r.task).map((r) => r.pid);
  const ours = running.filter((r) => r.ours && !r.task).map((r) => r.pid);
  const theirs = running.some((r) => !r.ours && !r.task) ? "; anything else was not started by this session: the user stops it" : "";

  if (task.length > 0) {
    const which = `the task's window session${ours.length > 0 ? " and what this session started there" : ""}`;

    return stop
      ? `${which} survived --stop: ${[...task, ...ours].join(", ")}; look at them, then lth work done ${issue} again${theirs}`
      : `with the user's OK, end ${which} with lth work done ${issue} --stop${theirs}`;
  }

  if (ours.length > 0 && !stop) return `stop what this session started there with lth work done ${issue} --stop${theirs}`;

  if (ours.length > 0)
    return `this session's survived --stop: ${ours.join(", ")}; look at them, then lth work done ${issue} again${theirs}`;

  return `they were not started by this session: the user stops them, then lth work done ${issue} again`;
}

/**
 * A process still running inside a task's worktree: its program's name, whether the agent's session running lth
 * started it, and whether it is the session lathe opened in the task's window, or was started by it.
 */
type Running = { pid: number; command: string; ours: boolean; task: boolean };

/** What still runs inside the worktree, and the task's window session wherever its folder is, but lth and its ancestors; Linux only. */
function runningInside(worktree: string, agent: AgentAdapter, sessions: WindowSessions): Running[] {
  const session = agent.agentSession();

  const panes = sessions.panes.filter((pid) => alive(pid) && sessions.has(pid));

  return [...new Set([...membersIn(undefined, worktree), ...panes])]
    .filter((pid) => !isLthOrAncestor(pid))
    .map((pid) => {
      let command = "";

      // Its program's name only, never its arguments: one may hold a secret (a token, a password in a URL).
      try {
        command = readlinkSync(`/proc/${pid}/exe`).split("/").pop() ?? "";
      } catch {
        try {
          command = readFileSync(`/proc/${pid}/comm`, "utf8").trim();
        } catch {
          // Gone, or not readable: its pid still says what it was.
        }
      }

      return { pid, command, ours: session !== undefined && agent.agentSession(pid) === session, task: sessions.has(pid) };
    });
}

/**
 * What still runs inside the worktree after its session was stopped, whatever launcher opened the task
 * (ADR 0019). Nothing is stopped unless asked: with `stop`, what the agent's session running lth started
 * there (a subagent's leftovers, which carry that session even once orphaned) goes, and so do the session lathe
 * opened in the task's window and what it started (ADR 0028), SIGTERM then SIGKILL.
 * What still runs then is said, and the worktree stays. Anything else (the user's shell, a tmux server,
 * an editor) is only ever stopped by the user. Outside Linux only the window's session is checked, and that is said.
 */
function leftInside(
  worktree: string,
  agent: AgentAdapter,
  stop: boolean,
  sessions: WindowSessions,
): { processes: string; stopped: number[]; running: Running[] } {
  const linux = existsSync("/proc/self");
  const look = (): Running[] =>
    linux
      ? runningInside(worktree, agent, sessions)
      : sessions.panes
          .filter((pid) => alive(pid) && sessions.has(pid))
          .map((pid) => ({ pid, command: "the agent", ours: false, task: true }));
  const targets = stop
    ? look()
        .filter((r) => r.ours || r.task)
        .map((r) => r.pid)
    : [];

  for (const pid of targets) signal(pid, "SIGTERM");

  waitEnded(targets);

  // Looked up again, folder and session both: a pid that left the worktree during the wait, or was given to
  // another process (the user's, there), is left.
  const still = look()
    .filter((r) => r.ours || r.task)
    .map((r) => r.pid);

  for (const pid of targets) if (still.includes(pid)) signal(pid, "SIGKILL");

  waitEnded(targets.filter((pid) => still.includes(pid)));

  const stopped = targets.filter((pid) => !alive(pid));
  const running = look();
  const said = [
    !linux && `not checked on ${process.platform}`,
    stopped.length > 0 && `stopped ${stopped.length}`,
    running.length > 0 && `${running.length} still running`,
  ].filter(Boolean);

  return { processes: said.length > 0 ? said.join("; ") : "none", stopped, running };
}
