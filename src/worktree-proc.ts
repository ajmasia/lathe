import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { isAbsolute, relative } from "node:path";

/** The processes of a task's worktree: which run, whose they are and where, and how one is ended. */

export const inFolder = (path: string, folder: string) => {
  const real = (p: string) => {
    try {
      return realpathSync(p);
    } catch {
      return p;
    }
  };

  const rel = relative(real(folder), real(path));

  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
};

/** Whether a process runs: a zombie, ended but not reaped, does not. */
export const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }

  // A process that ended but was not reaped yet (a zombie) answers the signal: it no longer runs.
  try {
    return !/^\d+ \(.*\) Z/.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return true;
  }
};

/** The process's parent and group: from /proc where there is one (Linux), else from ps (macOS). */
export function procStat(pid: number): { ppid: number; pgrp: number } | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    // The name in parentheses may hold spaces: the fields after it are what counts.
    const [, ppid, pgrp] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");

    return { ppid: Number(ppid), pgrp: Number(pgrp) };
  } catch {
    const ps = spawnSync("ps", ["-o", "ppid=,pgid=", "-p", String(pid)], { encoding: "utf8" });
    const [ppid, pgrp] = (ps.status === 0 ? ps.stdout : "").trim().split(/\s+/).map(Number);

    return Number.isInteger(ppid) && Number.isInteger(pgrp) ? { ppid: ppid!, pgrp: pgrp! } : undefined;
  }
}

/**
 * When a process started, as the system says it: with its pid it names one process, as a pid alone may be given to
 * another. From /proc where there is one (Linux), else from ps (macOS); nothing for one that does not run.
 */
export function startOf(pid: number): string | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");

    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
  } catch {
    return psStart(pid);
  }
}

/** When a process started, from ps: in one zone and language, as the text is compared with one taken earlier. */
export function psStart(pid: number): string | undefined {
  const ps = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", env: { ...process.env, LC_ALL: "C", TZ: "UTC" } });

  return (ps.status === 0 && ps.stdout.trim()) || undefined;
}

/** The system's session of a process (its leader's pid), from /proc only. */
export function sidOf(pid: number): number | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");

    return Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[3]);
  } catch {
    return undefined;
  }
}

/** Whether lth itself runs inside the session `pid` started: in its group, or below it. */
export function runsInside(pid: number): boolean {
  if (procStat(process.pid)?.pgrp === pid) return true;

  for (let p: number | undefined = process.pid, hops = 0; p && p > 1 && hops < 64; hops++) {
    if (p === pid) return true;

    p = procStat(p)?.ppid;
  }

  return false;
}

/** Sends `sig` to the process, or to its whole group when `group`; one gone already is no error. */
export function signal(pid: number, sig: NodeJS.Signals, group = false) {
  try {
    process.kill(group ? -pid : pid, sig);
  } catch {
    if (!group) return;

    try {
      process.kill(pid, sig);
    } catch {
      // Gone between the two calls.
    }
  }
}

/** Waits up to three seconds for every process given to end. */
export function waitEnded(pids: number[]) {
  const until = Date.now() + 3000;

  while (pids.some(alive) && Date.now() < until) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
}

/** The processes of group `pgrp` (of any group, without one) that still run with their folder inside `worktree`, from /proc. */
export function membersIn(pgrp: number | undefined, worktree: string): number[] {
  let entries: string[];

  try {
    entries = readdirSync("/proc").filter((e) => /^\d+$/.test(e));
  } catch {
    return [];
  }

  // Read from /proc only: a stat that cannot be read (another user's, under hidepid) is not a member, and runs no `ps`.
  const inGroup = (pid: number) => {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");

      return pgrp === undefined || Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[2]) === pgrp;
    } catch {
      return false;
    }
  };

  return entries
    .map(Number)
    .filter((pid) => pid !== process.pid && inGroup(pid) && alive(pid))
    .filter((pid) => {
      try {
        return inFolder(readlinkSync(`/proc/${pid}/cwd`), worktree);
      } catch {
        return false;
      }
    });
}

/** Whether `pid` is lth itself or one of its ancestors. */
export function isLthOrAncestor(pid: number): boolean {
  return ancestors(process.pid).includes(pid);
}

/** The process and its ancestors, nearest first, up to init. */
export function ancestors(pid: number): number[] {
  const chain: number[] = [];

  for (let p: number | undefined = pid, hops = 0; p && p > 1 && hops < 64; hops++) {
    chain.push(p);
    p = procStat(p)?.ppid;
  }

  return chain;
}
