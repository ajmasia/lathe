import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "./helpers.ts";

const RUNNER = join(import.meta.dirname, "..", "src", "group-run.ts");
// A process in a session of its own (outside the command's group) holding the output for 5 s; node
// rather than setsid, which macOS lacks.
const LEAVES_GROUP = `'${process.execPath}' -e 'require("node:child_process").spawn("sleep", ["5"], { detached: true, stdio: "inherit" }).unref()'`;
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  test(`a runner stopped by ${signal} stops the group first: what it started writes nothing later`, async (t) => {
    const dir = tempDir(t);
    const late = join(dir, "late.txt");
    const runner = spawn(process.execPath, [RUNNER, "10000", "sh", "-c", `sleep 1; echo late > '${late}'`], {
      cwd: dir,
      stdio: ["pipe", "ignore", "ignore"],
    });

    runner.stdin.end("");
    await pause(300);
    runner.kill(signal);
    await pause(1500);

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
