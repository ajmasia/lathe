import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { runsDir } from "../src/inspect.ts";
import { reviewAll } from "../src/review-all.ts";
import { call, cycle } from "./harness.ts";

type T = Parameters<typeof cycle>[0];

const finding = (extra: Record<string, unknown> = {}) => ({
  title: "a.txt greets the wrong world",
  severity: "blocker",
  kind: "technical",
  quote: { path: "a.txt", line: 1, text: "hello world" },
  confirm: "read a.txt",
  scenario: "a reader expects a greeting to the user",
  ...extra,
});

/** A task built and judged, ready for its review rounds, with a way to make a new commit. */
function judged(t: T) {
  const c = cycle(t);

  c.built();
  c.judge();

  let n = 0;
  const change = () => c.commit(`n${++n}.txt`, `${n}\n`, `fix(forge): n${n}`);

  return { ...c, change };
}

test("--all refuses a decline with no reason, or of a decision or a question, before any lens runs", (t) => {
  const c = judged(t);

  c.review("code", [
    finding(),
    finding({ kind: "decision", title: "who may read it", scenario: "a stranger" }),
    finding({ kind: "question", title: "is it reachable", scenario: "a path in" }),
  ]);
  c.change();

  let ran = 0;

  const run = () => {
    ran++;

    return [];
  };

  const all = (declined: string) => call(() => reviewAll(c.mem.hub, "6", c.repo, c.mem.hub, declined, process.env, run));

  assert.match(all("C1-1=").error ?? "", /declining C1-1 needs a reason/);
  assert.match(all("C1-2=we keep it").error ?? "", /C1-2 is a decision: only the user answers it/);
  // A question is the user's too: its lens refuses its decline, so --all does first (C1-1).
  assert.match(all("C1-3=not reachable").error ?? "", /C1-3 is a decision: only the user answers it/);
  assert.equal(ran, 0, "no lens ran, and no round was used");
});

test("a run that overlapped another only when it started does not take the sandbox's scratch for its change", (t) => {
  const c = judged(t);

  // The other lens's agent folder is there, and its run live, when this one starts; it ends while this one works.
  mkdirSync(join(c.repo, ".claude", ".cc-writes"), { recursive: true });

  const other = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
  const mark = join(runsDir(c.repo), `${other.pid}-other`);

  t.after(() => {
    other.kill();
    rmSync(mark, { force: true });
  });
  mkdirSync(runsDir(c.repo), { recursive: true });
  writeFileSync(mark, String(other.pid));

  const r = c.review("code", [], { FAKE_JUDGE_WRITES: "sandbox", FAKE_RUN_ENDS: mark });

  assert.equal(r.code, 0, JSON.stringify(r.error));
});

test("a uid with no entry in the user database runs a review and the judge", (t) => {
  const c = judged(t);
  const was = os.userInfo;

  os.userInfo = () => {
    throw new Error("uv_os_get_passwd returned ENOENT (no such file or directory)");
  };

  syncBuiltinESMExports();
  t.after(() => {
    os.userInfo = was;
    syncBuiltinESMExports();
  });

  c.change();
  assert.equal(c.review("code").code, 0, "the review");
  assert.equal(c.judge().code, 0, "the judge");
});
