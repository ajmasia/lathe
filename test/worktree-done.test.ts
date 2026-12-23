import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentAdapter } from "../src/agent/adapter.ts";
import { claude } from "../src/agent/claude.ts";
import { done } from "../src/output.ts";
import { taskDir } from "../src/task.ts";
import { leftHint, removeWorktree } from "../src/worktree.ts";
import { alive } from "../src/worktree-proc.ts";
import { call, REPO_ID } from "./harness.ts";
import { setup } from "./harness-tasks.ts";

test("removing a done task's worktree deletes its merged branch, and refuses one not done or with changes", (t) => {
  const { worktrees, start, remove, toDone, status } = setup(t);
  const path = join(worktrees, "feat", "6-task-6");

  start("6", { worktree: true });

  assert.equal(remove("6").code, 3, "not done yet");

  toDone("6");
  writeFileSync(join(path, "scratch.txt"), "x");

  const dirty = remove("6");

  assert.equal(dirty.code, 3);
  assert.ok(existsSync(path), "the worktree with changes stays");

  rmSync(join(path, "scratch.txt"));

  const r = remove("6");

  assert.equal(r.code, 0, JSON.stringify(r));
  assert.ok(!existsSync(path));
  assert.equal(r.data.branch, "deleted");
  assert.equal(status(true).data.tasks[0].worktree, null);
});

test("lth work done closes the task's tmux window when it is in the worktree, and leaves a renamed or moved one", (t) => {
  const { home, worktrees, tmuxLog, start, remove, toDone } = setup(t);
  const path = join(worktrees, "feat", "6-task-6");
  const windows = join(home, "windows.txt");

  start("6", { worktree: true });
  toDone("6");
  process.env.FAKE_TMUX_WINDOWS = windows;
  t.after(() => delete process.env.FAKE_TMUX_WINDOWS);
  writeFileSync(windows, [`@1\tlth-6\t${path}`, `@2\tmy-notes\t${path}`, `@3\tlth-6\t${home}`, `@4\tlth-66\t${path}`].join("\n") + "\n");

  const r = remove("6");

  assert.equal(r.code, 0);
  assert.equal(r.data.window, "closed");

  const kills = readFileSync(tmuxLog, "utf8")
    .split("\n")
    .filter((l) => l.startsWith("kill-window"));

  assert.deepEqual(kills, ["kill-window -t @1"], "only the window named lth-6 in the worktree");
});

test("lth work done finds the task's window by any of its panes, and leaves one with several when no process was recorded", (t) => {
  const { home, worktrees, tmuxLog, start, remove, toDone } = setup(t);
  const path = join(worktrees, "feat", "6-task-6");
  const windows = join(home, "windows.txt");

  start("6", { worktree: true });
  toDone("6");
  process.env.FAKE_TMUX_WINDOWS = windows;
  t.after(() => delete process.env.FAKE_TMUX_WINDOWS);
  writeFileSync(windows, [`@1\tlth-6\t${home}`, `@1\tlth-6\t${path}`, `@1\tlth-6\t${join(path, "src")}`].join("\n") + "\n");

  const r = remove("6");

  assert.equal(r.code, 3, JSON.stringify(r));
  assert.equal((r.data as { window?: string }).window, "lth-6");
  assert.doesNotMatch(readFileSync(tmuxLog, "utf8"), /kill-/);
  assert.ok(existsSync(path), "the worktree is kept");
});

test("lth work done with no window of the task, or no tmux server, closes nothing and says so", (t) => {
  for (const down of [false, true]) {
    const { tmuxLog, start, remove, toDone } = setup(t);

    if (down) process.env.FAKE_TMUX_DOWN = "1";

    t.after(() => delete process.env.FAKE_TMUX_DOWN);
    start("6", { worktree: true });
    toDone("6");

    const r = remove("6");

    assert.equal(r.code, 0);
    assert.equal(r.data.window, "none");
    assert.equal(r.data.session, "none");
    assert.doesNotMatch(existsSync(tmuxLog) ? readFileSync(tmuxLog, "utf8") : "", /kill-window/);
  }
});

test("lth work done leaves the window and the session lth itself runs in, and says so", (t) => {
  const { home, worktrees, tmuxLog, start, remove, toDone } = setup(t);
  const path = join(worktrees, "feat", "6-task-6");
  const windows = join(home, "windows.txt");
  const here = process.cwd();

  start("6", { worktree: true });
  toDone("6");
  writeFileSync(windows, `@1\tlth-6\t${path}\n`);
  Object.assign(process.env, { FAKE_TMUX_WINDOWS: windows, FAKE_TMUX_SELF: "@1", TMUX_PANE: "%1" });
  t.after(() => {
    process.chdir(here);

    for (const k of ["FAKE_TMUX_WINDOWS", "FAKE_TMUX_SELF", "TMUX_PANE"]) delete process.env[k];
  });

  // This very process as the task's background session, running in its worktree.
  appendFileSync(
    join(taskDir(REPO_ID, "6"), "events.jsonl"),
    JSON.stringify({ event: "opened", launcher: "background", pid: process.pid }) + "\n",
  );
  process.chdir(path);

  const r = remove("6");

  process.chdir(here);
  assert.equal(r.data.window, "left: lth runs in it");
  assert.equal(r.data.session, "left: lth runs in it");
  assert.doesNotMatch(readFileSync(tmuxLog, "utf8"), /kill-window/);
});

test("lth work done stops the task's background session, its whole group, before removing the worktree", (t) => {
  const { home, worktrees, start, open, remove, toDone } = setup(t);
  const path = join(worktrees, "feat", "6-task-6");
  const child = join(home, "child.pid");

  // An agent that keeps running, with a process of its own in its group.
  writeFileSync(
    join(process.env.PATH!.split(":")[0]!, "claude"),
    `#!/bin/sh\n'${process.execPath}' -e 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)' &\necho $! > '${child}'\nexec sleep 60\n`,
    {
      mode: 0o755,
    },
  );
  start("6", { worktree: true });

  const pid = open("6", "background").data;

  toDone("6");
  appendFileSync(join(taskDir(REPO_ID, "6"), "events.jsonl"), "not json\n");

  const until = Date.now() + 5000;

  while (!existsSync(child) && Date.now() < until) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);

  const opened = readFileSync(join(taskDir(REPO_ID, "6"), "events.jsonl"), "utf8")
    .split("\n")
    .filter((l) => l.startsWith("{"))
    .map((l) => JSON.parse(l))
    .find((e) => e.event === "opened");
  const r = remove("6");

  // Ended, or ended and not reaped yet by this test's process (a zombie).
  const gone = (p: number) => {
    try {
      process.kill(p, 0);
    } catch {
      return true;
    }

    try {
      return / Z /.test(readFileSync(`/proc/${p}/stat`, "utf8"));
    } catch {
      return true;
    }
  };

  assert.ok(pid);
  assert.equal(r.code, 0);
  assert.equal(r.data.session, "stopped");
  assert.ok(gone(opened.pid), "the session");
  assert.ok(gone(Number(readFileSync(child, "utf8"))), "what it started, even ignoring SIGTERM");
  assert.ok(!existsSync(path));
  assert.equal(remove("6").code, 3, "nothing left to remove");
});

test("lth work done stops every background session the task was opened with, not only the last", (t) => {
  const { start, open, remove, toDone } = setup(t);

  writeFileSync(join(process.env.PATH!.split(":")[0]!, "claude"), "#!/bin/sh\nexec sleep 60\n", { mode: 0o755 });
  start("6", { worktree: true });
  open("6", "background");
  open("6", "background");
  toDone("6");

  const pids = readFileSync(join(taskDir(REPO_ID, "6"), "events.jsonl"), "utf8")
    .split("\n")
    .filter((l) => l.startsWith("{"))
    .map((l) => JSON.parse(l))
    .filter((e) => e.event === "opened")
    .map((e) => e.pid as number);

  const running = (p: number) => {
    try {
      process.kill(p, 0);
    } catch {
      return false;
    }

    try {
      return !/ Z /.test(readFileSync(`/proc/${p}/stat`, "utf8"));
    } catch {
      return true;
    }
  };

  assert.equal(pids.length, 2);

  const r = remove("6");

  assert.equal(r.data.session, "stopped");
  assert.deepEqual(pids.filter(running), [], "both sessions");
});

test(
  "lth work done stops what an ended session left in its group inside the worktree, leaves what runs elsewhere, and says so",
  { skip: !existsSync("/proc/self") },
  (t) => {
    const { home, start, open, remove, toDone } = setup(t);
    const inside = join(home, "inside.pid");
    const outside = join(home, "outside.pid");
    const moved = join(home, "moved.pid");

    // An agent that ends at once, leaving one process in the worktree that ignores SIGTERM and one elsewhere.
    writeFileSync(
      join(process.env.PATH!.split(":")[0]!, "claude"),
      `#!/bin/sh\n'${process.execPath}' -e 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)' &\necho $! > '${inside}'\n(cd '${home}' && exec sleep 60) &\necho $! > '${outside}'\n'${process.execPath}' -e 'process.on("SIGTERM", () => process.chdir(process.argv[1])); setInterval(() => {}, 1000)' '${home}' &\necho $! > '${moved}'\n`,
      { mode: 0o755 },
    );
    start("6", { worktree: true });
    open("6", "background");
    toDone("6");

    const events = join(taskDir(REPO_ID, "6"), "events.jsonl");
    const leader = readFileSync(events, "utf8")
      .split("\n")
      .filter((l) => l.startsWith("{"))
      .map((l) => JSON.parse(l))
      .find((e) => e.event === "opened").pid as number;

    const running = (p: number) => {
      try {
        process.kill(p, 0);
      } catch {
        return false;
      }

      try {
        return !/ Z /.test(readFileSync(`/proc/${p}/stat`, "utf8"));
      } catch {
        return true;
      }
    };

    const until = Date.now() + 5000;

    while ((!existsSync(moved) || running(leader)) && Date.now() < until) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);

    const kept = Number(readFileSync(outside, "utf8"));
    const left = Number(readFileSync(inside, "utf8"));
    const away = Number(readFileSync(moved, "utf8"));

    t.after(() => {
      for (const p of [kept, left, away]) {
        try {
          process.kill(p, "SIGKILL");
        } catch {
          // Already gone.
        }
      }
    });
    assert.ok(!running(leader), "the leader has ended");
    assert.ok(running(left) && running(kept) && running(away));

    const r = remove("6");

    assert.equal(r.code, 0, JSON.stringify(r));
    assert.equal(r.data.session, "not running; stopped 1 left in its group");
    assert.ok(!running(left), "the member in the worktree, even ignoring SIGTERM");
    assert.ok(running(kept), "the member running elsewhere");

    // Checked again before SIGKILL: one no longer in the worktree (or a pid now held by another process) is left.
    assert.ok(running(away), "the member that left the worktree on SIGTERM");

    const closed = readFileSync(events, "utf8")
      .split("\n")
      .filter((l) => l.startsWith("{"))
      .map((l) => JSON.parse(l))
      .find((e) => e.event === "session-closed");

    assert.deepEqual(closed.stopped, [left]);
  },
);

test(
  "lth work done run by what an ended session left in its group leaves that group, and says so",
  { skip: !existsSync("/proc/self") || spawnSync("setsid", ["true"]).status !== 0 },
  (t) => {
    const { home, start, open, toDone } = setup(t);
    const go = join(home, "go");
    const out = join(home, "done.json");
    const member = join(home, "member.pid");
    const cli = join(import.meta.dirname, "..", "bin", "lth.js");

    // An agent that ends at once, leaving a process in the worktree that runs `lth work done` in a group of its own.
    writeFileSync(
      join(process.env.PATH!.split(":")[0]!, "claude"),
      `#!/bin/sh\n(while [ ! -e '${go}' ]; do sleep 0.1; done; setsid '${process.execPath}' '${cli}' work done 6 > '${out}'; exec sleep 60) &\necho $! > '${member}'\n`,
      { mode: 0o755 },
    );
    start("6", { worktree: true });
    open("6", "background");
    toDone("6");

    const pause = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    let until = Date.now() + 5000;

    while (!existsSync(member) && Date.now() < until) pause();

    const caller = Number(readFileSync(member, "utf8"));

    t.after(() => {
      try {
        process.kill(caller, "SIGKILL");
      } catch {
        // Already gone.
      }
    });
    writeFileSync(go, "");
    until = Date.now() + 15000;

    const answer = () => {
      try {
        return JSON.parse(readFileSync(out, "utf8"));
      } catch {
        return undefined;
      }
    };

    while (!answer() && Date.now() < until) pause();

    const r = answer();

    assert.equal(r.data.session, "left: lth runs in it", JSON.stringify(r));
    assert.doesNotThrow(() => process.kill(caller, 0), "the process that ran lth");
  },
);

test("a recorded session pid now held by a process running elsewhere is left alone", { skip: !existsSync("/proc/self") }, (t) => {
  const { home, start, remove, toDone } = setup(t);
  const other = spawn("sleep", ["30"], { cwd: home, stdio: "ignore" });

  t.after(() => other.kill());
  start("6", { worktree: true });
  toDone("6");
  appendFileSync(
    join(taskDir(REPO_ID, "6"), "events.jsonl"),
    JSON.stringify({ event: "opened", launcher: "background", pid: other.pid }) + "\n",
  );

  const r = remove("6");

  assert.equal(r.data.session, "not the task's");
  assert.doesNotThrow(() => process.kill(other.pid!, 0), "still running");
});

test(
  "lth work done lists what still runs in the worktree and keeps it; --stop stops only what this agent session started, orphaned too",
  { skip: !existsSync("/proc/self") },
  (t) => {
    const { home, worktrees, start, open, toDone, repo } = setup(t);
    const wt = join(worktrees, "feat", "6-task-6");
    const pids = join(home, "pids");
    const session = "424242";

    start("6", { worktree: true });
    open("6", "subagent");
    toDone("6");

    // Each started detached from the test and orphaned at once, with or without the agent's session in its environment.
    const orphan = (cwd: string, env: NodeJS.ProcessEnv, code: string) => {
      spawnSync("sh", ["-c", `cd '${cwd}' && ('${process.execPath}' -e '${code}' </dev/null >/dev/null 2>&1 & echo $! >> '${pids}')`], {
        stdio: "ignore",
        timeout: 5000,
        env,
      });

      return Number(readFileSync(pids, "utf8").trim().split("\n").at(-1));
    };

    const plain = { ...process.env };

    delete plain.CLAUDE_PID;

    const left = orphan(wt, { ...plain, CLAUDE_PID: session }, 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)');
    const user = orphan(wt, plain, "setInterval(() => {}, 1000)");
    const elsewhere = orphan(home, { ...plain, CLAUDE_PID: session }, "setInterval(() => {}, 1000)");

    t.after(() => {
      for (const p of [left, user, elsewhere]) {
        try {
          process.kill(p, "SIGKILL");
        } catch {
          // Already gone.
        }
      }
    });

    // lth runs in that agent session.
    const before = process.env.CLAUDE_PID;

    process.env.CLAUDE_PID = session;
    t.after(() => (before === undefined ? delete process.env.CLAUDE_PID : (process.env.CLAUDE_PID = before)));
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);

    // Without --stop: nothing is stopped, the worktree stays, and what runs there is named.
    const kept = call(() => done(removeWorktree(repo, REPO_ID, "6", claude)));

    assert.equal(kept.code, 3, JSON.stringify(kept));
    assert.match(kept.error!, /still run/);
    assert.match(kept.hint!, /lth work done 6 --stop/);
    assert.deepEqual(
      (kept.data as { running: { pid: number; ours: boolean }[] }).running.map((r) => [r.pid, r.ours]).sort(),
      [
        [left, true],
        [user, false],
      ].sort(),
    );
    assert.equal(existsSync(wt), true, "the worktree is kept");
    assert.equal((kept.data as { processes: string }).processes, "2 still running", "what the answer and the log say");
    assert.ok(
      (kept.data as { running: { command: string }[] }).running.every((r) => r.command === "node"),
      "each named by its program, never its arguments",
    );
    assert.doesNotMatch(JSON.stringify(kept), /setInterval/, "no argument reaches the answer");
    assert.equal(alive(left) && alive(user), true, "nothing stopped");

    // --stop stops what this session started; the user's program still keeps the worktree.
    const stopped = call(() => done(removeWorktree(repo, REPO_ID, "6", claude, true)));

    assert.equal(stopped.code, 3, JSON.stringify(stopped));
    assert.equal(alive(left), false, "this session's orphaned leftover, even ignoring SIGTERM");
    assert.equal(alive(user), true, "the user's program is never stopped by lth");
    assert.equal((stopped.data as { processes: string }).processes, "stopped 1; 1 still running");
    assert.deepEqual(
      (stopped.data as { running: { pid: number }[] }).running.map((r) => r.pid),
      [user],
    );
    assert.equal(alive(elsewhere), true, "the one elsewhere");

    // Once the user's program has ended, the worktree goes.
    process.kill(user, "SIGKILL");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);

    const removed = call(() => done(removeWorktree(repo, REPO_ID, "6", claude, true)));

    assert.equal(removed.code, 0, JSON.stringify(removed));
    assert.equal(existsSync(wt), false);
  },
);

test(
  "lth work done --stop from outside an agent's session stops nothing, and names what runs",
  { skip: !existsSync("/proc/self") },
  (t) => {
    const { worktrees, start, open, toDone, repo } = setup(t);
    const wt = join(worktrees, "feat", "6-task-6");

    start("6", { worktree: true });
    open("6", "subagent");
    toDone("6");

    const left = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore", cwd: wt });

    t.after(() => {
      try {
        process.kill(left.pid!, "SIGKILL");
      } catch {
        // Already gone.
      }
    });
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);

    const agent: AgentAdapter = { ...claude, agentSession: () => undefined };
    const r = call(() => done(removeWorktree(repo, REPO_ID, "6", agent, true)));

    assert.equal(r.code, 3);
    assert.deepEqual(
      (r.data as { running: { pid: number; ours: boolean }[] }).running.map((p) => [p.pid, p.ours]),
      [[left.pid, false]],
    );
    assert.equal(alive(left.pid!), true);
  },
);

test("what lth work done says of the processes left in a worktree follows whose they are", () => {
  const ours = { pid: 11, command: "vitest", ours: true };
  const theirs = { pid: 12, command: "tmux", ours: false };

  assert.match(leftHint("6", [ours], false), /lth work done 6 --stop/);
  assert.match(
    leftHint("6", [ours], true),
    /this session's survived --stop: 11/,
    "one of ours that outlived SIGKILL is not called the user's",
  );
  assert.match(leftHint("6", [theirs], true), /not started by this session/);

  const task = { pid: 13, command: "claude", ours: false, task: true };

  assert.match(leftHint("6", [task, theirs], false), /the task's window session with lth work done 6 --stop; anything else/);
  assert.match(leftHint("6", [task], true), /survived --stop: 13/);
  assert.doesNotMatch(leftHint("6", [theirs], true), /--stop/);
});

test(
  "lth work done --stop sends SIGKILL only to a process still of this session: a pid that changed hands is left",
  { skip: !existsSync("/proc/self") },
  (t) => {
    const { worktrees, start, open, toDone, repo } = setup(t);
    const wt = join(worktrees, "feat", "6-task-6");

    start("6", { worktree: true });
    open("6", "subagent");
    toDone("6");

    // It ignores SIGTERM, and after it the adapter no longer says it is this session's, as for a pid given to another process.
    const left = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], {
      detached: true,
      stdio: "ignore",
      cwd: wt,
    });

    t.after(() => {
      try {
        process.kill(left.pid!, "SIGKILL");
      } catch {
        // Already gone.
      }
    });
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);

    let asked = 0;
    const agent: AgentAdapter = {
      ...claude,
      agentSession: (pid?: number) => {
        if (pid === undefined) return "s";

        asked++;

        return asked <= 1 ? "s" : undefined;
      },
    };
    const r = call(() => done(removeWorktree(repo, REPO_ID, "6", agent, true)));

    assert.equal(r.code, 3, JSON.stringify(r));
    assert.equal(alive(left.pid!), true, "not killed once it was no longer this session's");
  },
);
