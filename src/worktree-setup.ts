import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { getValue, readRepoConfig } from "./config.ts";
import { appendEvent } from "./task.ts";

/** What the repo's `worktree.setup` came to in a new worktree. */
export interface SetupRun {
  command: string;
  ok: boolean;
  /** Its exit code; null when it did not finish. */
  exit: number | null;
  timedOut: boolean;
  /** Everything it printed, in the task's folder. */
  log: string;
}

/** How long the setup may take unless the repo's config says otherwise. */
const DEFAULT_TIMEOUT_S = 600;

/** Runs a command in a process group of its own and stops the group after it. */
const GROUP_RUN = join(import.meta.dirname, "group-run.ts");

/**
 * Runs the repo's `worktree.setup` in the checkout at `path`, within `worktree.setup_timeout` seconds, its output
 * kept in `log`; `why` says how it failed. Without the setting nothing runs.
 */
export function runSetup(
  repoId: string,
  path: string,
  log: string,
  port: number | undefined,
): { setup: SetupRun; why?: string } | undefined {
  const repo = readRepoConfig(repoId);
  const command = getValue(repo, "worktree.setup");

  if (typeof command !== "string" || command.trim() === "") return undefined;

  const raw = getValue(repo, "worktree.setup_timeout");
  const seconds = typeof raw === "string" && /^[1-9]\d*$/.test(raw) ? Number(raw) : DEFAULT_TIMEOUT_S;

  writeFileSync(log, "", { mode: 0o600 });

  // Straight to the log, so what it printed is kept however it ends. In a process group of its own, stopped
  // whole when it exits or runs out of time: an install that hangs leaves nothing writing in the worktree.
  const script = `exec >>"$1" 2>&1\nshift\n${command}`;
  const r = spawnSync(process.execPath, [GROUP_RUN, String(seconds * 1000), "sh", "-c", script, "sh", log], {
    cwd: path,
    env: { ...process.env, ...(port ? { PORT: String(port) } : {}) },
    input: "",
    encoding: "utf8",
    timeout: seconds * 1000 + 5000,
  });
  let ran: { status?: number | null; timedOut?: boolean; error?: string };

  try {
    ran = JSON.parse(r.stdout) as typeof ran;
  } catch {
    ran = { error: r.error?.message ?? `the process group runner exited with ${r.status}` };
  }

  const timedOut = ran.timedOut === true || (r.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT";
  const exit = timedOut ? null : (ran.status ?? null);
  const setup: SetupRun = { command, ok: exit === 0, exit, timedOut, log };

  if (setup.ok) return { setup };

  const why = timedOut
    ? `did not finish in time (worktree.setup_timeout, ${seconds}s)`
    : `failed (${ran.error ?? (exit === null ? "stopped by a signal" : `exit ${exit}`)})`;

  return { setup, why };
}

/**
 * Prepares a task's new worktree with the repo's `worktree.setup`, its output kept in the task's `setup.log`. A
 * failure or a timeout is a warning, and the worktree stays.
 */
export function prepare(
  repoId: string,
  dir: string,
  path: string,
  port: number | undefined,
): { setup: SetupRun; warning?: string } | undefined {
  const log = join(dir, "setup.log");
  const ran = runSetup(repoId, path, log, port);

  if (!ran) return undefined;

  const { setup, why } = ran;

  appendEvent(dir, { event: "setup", ...setup });

  if (why === undefined) return { setup };

  return {
    setup,
    warning: `the worktree was created, but its setup ${why}: read ${log}, then run it there by hand (${setup.command})`,
  };
}
