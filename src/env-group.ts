/**
 * The process group `lth env up` leaves running for a task (#227): started detached with its output in the task's
 * folder, recorded there, and stopped whole by `lth env down` or `lth work done`.
 */
import { spawn } from "node:child_process";
import { closeSync, existsSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LthError } from "./output.ts";
import { alive, membersIn, runsInside, signal, startOf, waitEnded } from "./worktree-proc.ts";

const files = (dir: string) => ({ record: join(dir, "env.json"), log: join(dir, "env.log"), exit: join(dir, "env.exit") });

/** Runs the command as its child, so the group's leader outlives it to write its exit code. */
const KEEP_EXIT = 'sh -c "$1"\necho $? > "$2"';

/** Starts `command` in the background in a group of its own; its output goes to the task's `env.log`, made anew. */
export function startGroup(dir: string, checkout: string, command: string, env: NodeJS.ProcessEnv): void {
  const { record, log, exit } = files(dir);

  rmSync(exit, { force: true });
  rmSync(log, { force: true });

  const fd = openSync(log, "a", 0o600);
  const child = spawn("sh", ["-c", KEEP_EXIT, "sh", command, exit], { cwd: checkout, env, detached: true, stdio: ["ignore", fd, fd] });

  closeSync(fd);
  child.once("error", () => {});

  if (child.pid === undefined) throw new LthError("env.up could not be started", "check that sh is on PATH, then lth env up again");

  child.unref();
  // With when it started, as a pid alone may be given to another process later.
  writeFileSync(record, JSON.stringify({ pid: child.pid, started: startOf(child.pid) }) + "\n", { mode: 0o600 });
}

/** The exit code of what `lth env up` started, once it has ended. */
export function exitOf(dir: string): number | undefined {
  const { exit } = files(dir);
  const text = existsSync(exit) ? readFileSync(exit, "utf8").trim() : "";

  return text === "" ? undefined : Number(text);
}

/** The log of what `lth env up` started: where it is and what it holds. */
export function logOf(dir: string): { path: string; text: string } {
  const { log } = files(dir);

  return { path: log, text: existsSync(log) ? readFileSync(log, "utf8") : "" };
}

/** The processes of the group that still run, each pid with its leader's identity checked; none when nothing is recorded. */
function running(dir: string, checkout: string): { leader: number; pids: number[] } | undefined {
  const { record } = files(dir);

  if (!existsSync(record)) return undefined;

  let group: { pid: number; started?: string };

  try {
    group = JSON.parse(readFileSync(record, "utf8")) as typeof group;
  } catch {
    throw new LthError(`${record} is not valid JSON`, "stop the environment by hand, then remove the file");
  }

  const { pid, started } = group;

  // The pid was given to another process, so the group is gone: a group's id is never reused while it has members.
  if (alive(pid) && startOf(pid) !== started) return { leader: pid, pids: [] };

  // With its leader gone, only what still works in the task's checkout is surely the task's.
  if (!alive(pid)) return { leader: pid, pids: membersIn(pid, checkout) };

  return { leader: pid, pids: [...new Set([pid, ...membersIn(pid, "/")])] };
}

/** Whether an `lth env up` was not taken down yet, whether or not its processes still run. */
export const isRecorded = (dir: string): boolean => existsSync(files(dir).record);

/** Drops the record of an environment that was taken down. */
export const forget = (dir: string): void => rmSync(files(dir).record, { force: true });

/** Whether what `lth env up` started still runs. */
export const isRunning = (dir: string, checkout: string): boolean => (running(dir, checkout)?.pids.length ?? 0) > 0;

/** Stops what `lth env up` started and still runs, SIGTERM then SIGKILL; whether there was anything to stop. */
export function stopGroup(dir: string, checkout: string): boolean {
  const group = running(dir, checkout);

  if (!group) return false;

  const { leader, pids } = group;

  if (pids.some(runsInside))
    throw new LthError("lth itself runs inside the environment lth env up started", "run it again from a shell outside it", 3);

  if (pids.length > 0) {
    // By the group while its leader runs, so what it starts meanwhile goes too; else one by one.
    const whole = pids.includes(leader);

    const send = (sig: NodeJS.Signals, to: number[]) => (whole ? signal(leader, sig, true) : to.forEach((pid) => signal(pid, sig)));

    send("SIGTERM", pids);
    waitEnded(pids);

    const still = membersIn(leader, whole ? "/" : checkout);

    if (whole || still.length > 0) send("SIGKILL", still);

    waitEnded(pids);
  }

  return pids.length > 0;
}
