/**
 * Runs one command in a process group of its own and stops the whole group when the command exits or
 * runs out of time, so nothing it left running in the background can write after lth looks at the
 * checkout. Run as its own process so the caller stays synchronous (`spawnSync` on this file):
 * `node group-run.ts <timeout ms> <command> [args...]`, the command's input on stdin. It answers one
 * JSON line on stdout: `{status, stdout, timedOut}`, or `{error}` when the command could not start.
 * A process that leaves the group on purpose (its own session) is not stopped: the group is what the
 * agent's sandbox starts its commands in.
 */
import { spawn } from "node:child_process";
import { writeSync } from "node:fs";

const [limit, command, ...args] = process.argv.slice(2);
const answer = (value: unknown) => writeSync(1, JSON.stringify(value) + "\n");

async function main() {
  const chunks: Buffer[] = [];

  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);

  // detached: the command leads a new process group, so -pid reaches everything it started in it.
  const child = spawn(command!, args, { detached: true, stdio: ["pipe", "pipe", "inherit"] });
  const out: Buffer[] = [];
  let status: number | null = null;
  let timedOut = false;

  const stopGroup = () => {
    try {
      if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
    } catch {
      // The group is gone already: nothing left to stop.
    }
  };

  const timer = setTimeout(() => {
    timedOut = true;
    stopGroup();
  }, Number(limit));

  child.on("error", (e: NodeJS.ErrnoException) => {
    clearTimeout(timer);
    answer({ error: e.code ?? e.message });
    process.exit(0);
  });

  child.stdout.on("data", (d: Buffer) => out.push(d));

  // The command is done: whatever it left in its group is stopped now, before the answer.
  child.on("exit", (code) => {
    clearTimeout(timer);
    status = code;
    stopGroup();
  });

  // Its output is whole once every process holding the pipe is gone.
  child.on("close", () => {
    answer({ status, stdout: Buffer.concat(out).toString("utf8"), timedOut });
    process.exit(0);
  });

  child.stdin.on("error", () => {
    // A command that exits without reading its input: what it answered still counts.
  });
  child.stdin.end(Buffer.concat(chunks));
}

await main();
