import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, openSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AgentAdapter } from "./agent/adapter.ts";
import { getValue, readRepoConfig } from "./config.ts";
import { git, mainWorktree } from "./git.ts";
import { LthError } from "./output.ts";
import { worktreeDir, repoStateDir } from "./paths.ts";
import { appendEvent, readState, taskDir, writeState, type TaskState } from "./task.ts";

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

/** The first free port from `worktree.port_base`, or undefined when the repo sets none. */
export function pickPort(repoId: string): number | undefined {
  const raw = config(repoId, "worktree.port_base");

  if (typeof raw !== "string" || !/^\d+$/.test(raw)) return undefined;

  const taken = new Set(withWorktree(repoId).map(({ task }) => task.port));

  for (let port = Number(raw) + 1; ; port++) if (!taken.has(port)) return port;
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

/** Runs the repo's `worktree.setup` in a new worktree; a failure is a warning, and the worktree stays. */
export function prepare(repoId: string, dir: string, path: string, port: number | undefined): string | undefined {
  const setup = config(repoId, "worktree.setup");

  if (typeof setup !== "string" || setup.trim() === "") return undefined;

  const r = spawnSync("sh", ["-c", setup], {
    cwd: path,
    env: { ...process.env, ...(port ? { PORT: String(port) } : {}) },
    encoding: "utf8",
    timeout: 600_000,
  });
  const ok = r.status === 0;

  appendEvent(dir, { event: "setup", ok, ...(ok ? {} : { error: (r.stderr || r.error?.message || "").trim().split("\n").at(-1) }) });

  return ok ? undefined : `the worktree was created, but its setup failed (${setup}): run it there by hand`;
}

const shellWord = (s: string) => (/^[A-Za-z0-9_./:=@%+-]+$/.test(s) ? s : `'${s.replaceAll("'", "'\\''")}'`);

export type Launcher = "tmux" | "print" | "background";

/**
 * Starts the agent in the task's worktree with `lth resume <issue>` as its first message, through a
 * swappable launcher (ADR 0007): a new tmux window when inside tmux, else the command printed; or a
 * session with no one attached, its output kept with the task.
 */
export function openTask(
  adapter: AgentAdapter,
  repoId: string,
  issue: string,
  chosen?: Launcher,
): { launcher: Launcher; command: string; log?: string } {
  const dir = taskDir(repoId, issue);
  const task = readState(dir);

  if (!task) throw new LthError(`no task for ${issue}`, `start it with lth work start ${issue} --worktree`, 3);

  if (!task.worktree || !existsSync(task.worktree)) {
    throw new LthError(`task ${issue} has no worktree`, `start it in one: lth work start ${issue} --worktree`, 3);
  }

  const prompt = `lth resume ${issue}`;
  const env = task.port ? { PORT: String(task.port) } : {};
  const launcher: Launcher = chosen ?? (process.env.TMUX && spawnSync("tmux", ["-V"]).status === 0 ? "tmux" : "print");
  const session = adapter.sessionCommand({ prompt });
  const line = [...Object.entries(env).map(([k, v]) => `${k}=${v}`), ...session].map(shellWord).join(" ");

  if (launcher === "print") return { launcher, command: `cd ${shellWord(task.worktree)} && ${line}` };

  if (launcher === "tmux") {
    const args = [
      "new-window",
      "-c",
      task.worktree,
      "-n",
      `lth-${issue}`,
      ...Object.entries(env).flatMap(([k, v]) => ["-e", `${k}=${v}`]),
      session.map(shellWord).join(" "),
    ];
    const r = spawnSync("tmux", args, { encoding: "utf8" });

    if (r.status !== 0)
      throw new LthError(
        `tmux did not open a window: ${(r.stderr || "").trim()}`,
        "open it yourself: lth work open " + issue + " --launcher print",
      );

    appendEvent(dir, { event: "opened", launcher });

    return { launcher, command: `tmux ${args.map(shellWord).join(" ")}` };
  }

  const background = adapter.backgroundCommand({ prompt });
  const log = join(dir, "session.log");
  const fd = openSync(log, "a", 0o600);
  const child = spawn(background[0]!, background.slice(1), {
    cwd: task.worktree,
    env: { ...process.env, ...env },
    detached: true,
    stdio: ["ignore", fd, fd],
  });

  // A command that cannot start has no pid, and its error would come after lth has answered.
  if (child.pid === undefined)
    throw new LthError(`${background[0]} could not be started`, `check that ${background[0]} is on PATH, then open the task again`);

  child.unref();
  appendEvent(dir, { event: "opened", launcher, pid: child.pid });

  return { launcher, command: background.map(shellWord).join(" "), log };
}

/** Removes a done task's worktree; one with changes not committed is left, and said so. */
export function removeWorktree(cwd: string, repoId: string, issue: string): { removed: string; branch: "deleted" | "kept" } {
  const dir = taskDir(repoId, issue);
  const task = readState(dir);

  if (!task) throw new LthError(`no task for ${issue}`, "lth status lists the tasks", 3);

  if (task.state !== "done") throw new LthError(`task ${issue} is ${task.state}, not done`, `close it first: lth work close ${issue}`, 3);

  if (!task.worktree || !existsSync(task.worktree)) throw new LthError(`task ${issue} has no worktree`, "nothing to remove", 3);

  const dirty = git(task.worktree, "status", "--porcelain");

  if (!dirty.ok || dirty.out !== "") {
    throw new LthError(
      `the worktree of ${issue} has changes not committed`,
      `look at them in ${task.worktree}; commit or drop them, then lth work done ${issue}`,
      3,
    );
  }

  // From the repo's own checkout: run from inside the worktree, removing it would leave no folder to run in.
  const main = mainWorktree(cwd) ?? cwd;
  const r = git(main, "worktree", "remove", task.worktree);

  if (!r.ok)
    throw new LthError(`git could not remove the worktree: ${r.err.split("\n")[0]}`, "fix what git says, then lth work done again");

  // Deleted only when merged into what git can see; a branch with work not merged stays.
  const branch = git(main, "branch", "-d", task.branch).ok ? "deleted" : "kept";

  // The state forgets the worktree: starting the task again must not build it anew.
  const rest: TaskState = { ...task };

  delete rest.worktree;
  writeState(dir, rest);
  appendEvent(dir, { event: "worktree-removed", path: task.worktree, branch });

  return { removed: task.worktree, branch };
}
