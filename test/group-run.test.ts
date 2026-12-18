import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { tempDir } from "./helpers.ts";

const RUNNER = join(import.meta.dirname, "..", "src", "group-run.ts");
// A process in a session of its own (outside the command's group) holding the output for 5 s; node
// rather than setsid, which macOS lacks.
const LEAVES_GROUP = `'${process.execPath}' -e 'require("node:child_process").spawn("sleep", ["5"], { detached: true, stdio: "inherit" }).unref()'`;
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

// Loaded before the runner (--import): says on fd 3 when the runner starts reading its input, the
// moment before it starts the group.
const READING = `data:text/javascript,${encodeURIComponent(
  'import { writeSync } from "node:fs"; const s = process.stdin; const it = s[Symbol.asyncIterator].bind(s); s[Symbol.asyncIterator] = () => { writeSync(3, "reading\\n"); return it(); };',
)}`;

/** What `promise` gives; fails after `limit` ms. */
async function within<T>(promise: Promise<T>, what: string, limit = 10000): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, fail) => {
    timer = setTimeout(() => fail(new Error(`waited ${limit} ms for ${what}`)), limit);
  });

  try {
    return await Promise.race([promise, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** Resolves once `check` holds, polling; fails after `limit` ms. */
async function until(check: () => boolean, what: string, limit = 10000): Promise<void> {
  const end = Date.now() + limit;

  while (!check()) {
    if (Date.now() > end) assert.fail(`waited ${limit} ms for ${what}`);

    await pause(5);
  }
}

// The command alone in its group: writes its pid to the ready file, then the late file 30 s later, far
// past any delay in signalling it.
const LATE_WRITER =
  'const fs = require("node:fs"); fs.writeFileSync(process.argv[1], process.pid + "\\n"); setTimeout(() => fs.writeFileSync(process.argv[2], "late"), 30000);';

/** Whether the process runs: a zombie left unreaped (a container whose init reaps nothing) does not. */
const running = (pid: number) => {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }

  return processState(pid) !== "Z";
};

/** A process's state letter: from /proc on Linux, from `ps` elsewhere, "" when neither answers. */
function processState(pid: number): string {
  try {
    // The state follows the command's name, which is in parentheses and may hold spaces itself.
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");

    return stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3);
  } catch {
    return (
      spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" })
        .stdout?.trim()
        .charAt(0) ?? ""
    );
  }
}

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  test(`a runner stopped by ${signal} before the group starts handles it: its handlers come first`, async (t) => {
    const runner = spawn(process.execPath, ["--import", READING, RUNNER, "10000", "sh", "-c", "exit 0"], {
      stdio: ["pipe", "ignore", "ignore", "pipe"],
    });
    const exited = new Promise<number | null>((done) => runner.on("exit", (code) => done(code)));

    // A failed test leaves nothing running to hold the test file open.
    t.after(() => {
      runner.kill("SIGKILL");
      runner.stdin?.destroy();
      runner.stdio[3]!.destroy();
    });

    // Its input stays open: the runner waits on it and has not started the group.
    const reading = await within(
      Promise.race([new Promise<boolean>((done) => runner.stdio[3]!.once("data", () => done(true))), exited.then(() => false)]),
      "the runner to read its input",
    );

    assert.equal(reading, true, "the runner exited before it read its input");
    runner.kill(signal);

    assert.equal(await within(exited, "the runner to exit"), 128 + os.constants.signals[signal]);
  });

  test(`a runner stopped by ${signal} as soon as the group starts stops the group first: it writes nothing later`, async (t) => {
    const dir = tempDir(t);
    const ready = join(dir, "ready");
    const late = join(dir, "late.txt");
    const runner = spawn(process.execPath, [RUNNER, "10000", process.execPath, "-e", LATE_WRITER, ready, late], {
      cwd: dir,
      stdio: ["pipe", "ignore", "ignore"],
    });
    // The command's pid, once it has written it: also its group's id.
    const command: { pid?: number } = {};

    // A failed test leaves nothing running to hold the test file open, nor to write later.
    t.after(() => {
      runner.kill("SIGKILL");

      try {
        if (command.pid !== undefined) process.kill(-command.pid, "SIGKILL");
      } catch {
        // The group is gone already.
      }
    });

    let gone = false;
    const exited = new Promise<number | null>((done) =>
      runner.on("exit", (code) => {
        gone = true;
        done(code);
      }),
    );

    runner.stdin.end("");

    // The command has started, so the group exists: the signal goes now, with no pause before it.
    await until(() => gone || (existsSync(ready) && readFileSync(ready, "utf8").endsWith("\n")), "the ready file");
    assert.equal(gone, false, "the runner exited before the command started");

    const pid = Number(readFileSync(ready, "utf8"));

    command.pid = pid;

    runner.kill(signal);

    assert.equal(await within(exited, "the runner to exit"), 128 + os.constants.signals[signal]);

    // Once the command no longer runs, it can write nothing: one left running would write first.
    await until(() => !running(pid), "the command to be gone");

    assert.equal(existsSync(late), false);
  });
}

test("once the command exited, a process outside its group holding the output does not stretch the wait past the limit", (t) => {
  const started = Date.now();
  const r = spawnSync(process.execPath, [RUNNER, "1000", "sh", "-c", `${LEAVES_GROUP}; echo done`], {
    cwd: tempDir(t),
    input: "",
    encoding: "utf8",
    timeout: 8000,
  });
  const answer = JSON.parse(r.stdout) as { status: number; stdout: string; timedOut: boolean };

  assert.ok(Date.now() - started < 2500, `took ${Date.now() - started} ms`);
  assert.deepEqual(answer, { status: 0, stdout: "done\n", timedOut: false });
});

test("a command out of time answers at the limit, even with its output held outside its group", (t) => {
  const started = Date.now();
  const r = spawnSync(process.execPath, [RUNNER, "1000", "sh", "-c", `${LEAVES_GROUP}; sleep 10`], {
    cwd: tempDir(t),
    input: "",
    encoding: "utf8",
    timeout: 8000,
  });
  const answer = JSON.parse(r.stdout) as { timedOut: boolean };

  assert.ok(Date.now() - started < 2500, `took ${Date.now() - started} ms`);
  assert.equal(answer.timedOut, true);
});
