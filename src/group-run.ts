/**
 * Runs one command in a process group of its own and stops the whole group when the command exits or
 * runs out of time, so nothing it left running in the background can write after lth looks at the
 * checkout. Run as its own process so the caller stays synchronous (`spawnSync` on this file):
 * `node group-run.ts <timeout ms> <command> [args...]`, the command's input on stdin. It answers one
 * JSON line on stdout: `{status, stdout, timedOut}`, or `{error}` when the command could not start.
 * A process that leaves the group on purpose (its own session) is not stopped: the group is what the
 * agent's sandbox starts its commands in. A SIGKILL of this runner leaves the group running.
 */
import { spawn } from "node:child_process";
import { writeSync } from "node:fs";

const [limit, command, ...args] = process.argv.slice(2);
const answer = (value: unknown) => writeSync(1, JSON.stringify(value) + "\n");

async function main() {
  // The group's id once it has started: the handlers below exist before it does.
  const group: { pid?: number } = {};

  const stopGroup = () => {
    try {
      if (group.pid !== undefined) process.kill(-group.pid, "SIGKILL");
    } catch {
      // The group is gone already: nothing left to stop.
    }
  };

  // Stopped itself (Ctrl-C reaches lth's group, not the command's): the group goes first. Installed
  // before the group starts, so a signal that comes as soon as it starts cannot take the runner alone.
  for (const [signal, n] of [
    ["SIGINT", 2],
    ["SIGTERM", 15],
    ["SIGHUP", 1],
  ] as const) {
    process.on(signal, () => {
      stopGroup();
      process.exit(128 + n);
    });
  }

  const chunks: Buffer[] = [];

  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);

  // detached: the command leads a new process group, so -pid reaches everything it started in it.
  // Its stderr is dropped (nobody read it): a process it left outside the group cannot hold ours open.
  const child = spawn(command!, args, { detached: true, stdio: ["pipe", "pipe", "ignore"] });

  group.pid = child.pid;

  const out: Buffer[] = [];
  let status: number | null = null;
  let timedOut = false;

  // The limit holds even after the command exited: a process outside the group that still holds its
  // output does not keep lth waiting, and what the command answered still counts.
  let exited = false;

  const finish = () => {
    answer({ status, stdout: Buffer.concat(out).toString("utf8"), timedOut });
    process.exit(0);
  };

  const timer = setTimeout(() => {
    if (exited) return finish();

    // Out of time: the group is stopped and lth gets its answer now, whoever else holds the output.
    timedOut = true;
    stopGroup();
    finish();
  }, Number(limit));

  child.on("error", (e: NodeJS.ErrnoException) => {
    clearTimeout(timer);
    answer({ error: e.code ?? e.message });
    process.exit(0);
  });

  child.stdout.on("data", (d: Buffer) => out.push(d));

  // The command is done: whatever it left in its group is stopped now, before the answer.
  child.on("exit", (code) => {
    exited = true;
    status = code;
    stopGroup();
  });

  // Its output is whole once every process holding the pipe is gone.
  child.on("close", finish);

  child.stdin.on("error", () => {
    // A command that exits without reading its input: what it answered still counts.
  });
  child.stdin.end(Buffer.concat(chunks));
}

await main();
