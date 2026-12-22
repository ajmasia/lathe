import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { claude } from "../src/agent/claude.ts";
import { git, tempDir } from "./helpers.ts";
import { removeLeftovers } from "../src/inspect.ts";
import { cycle } from "./harness.ts";

test("a judge that changes a tracked file, commits, writes and fails, or leaves a new file has its verdict thrown away", (t) => {
  const c = cycle(t);

  c.built();

  for (const [what, changed] of [
    ["file", "files: a.txt"],
    ["commit", "HEAD moved"],
    ["then-fail", "files: a.txt"],
    ["untracked", "files: planted.txt"],
  ]) {
    const r = c.judge({ FAKE_JUDGE_WRITES: what });
    const wrote = c
      .events()
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l))
      .filter((e) => e.event === "judge-wrote")
      .at(-1);

    assert.equal(r.code, 3, what);
    assert.ok(wrote.what.startsWith(changed!), `${what}: ${wrote.what}`);
    assert.ok(!existsSync(join(c.dir(), "verdict.json")), what);

    git(c.repo, c.env, "reset", "-q", "--hard", what === "commit" ? "HEAD~1" : "HEAD");
    rmSync(join(c.repo, "planted.txt"), { force: true });

    // Each write is a round; the user's approved unblock after the third starts the count again.
    if (c.state().state === "blocked") c.move("6", "built", { approve: c.move("6", "built").data.hash });
  }
});

test("a judge that keeps changing the checkout reaches the user after three rounds", (t) => {
  const c = cycle(t);
  const writes = { FAKE_JUDGE_WRITES: "untracked" };

  c.built();

  for (const round of [1, 2]) {
    assert.equal(c.judge(writes).code, 3);
    assert.equal(c.state().judgeRounds, round);
    rmSync(join(c.repo, "planted.txt"));
  }

  c.judge(writes);

  assert.equal(c.state().state, "blocked");
});

test("ignored files a test run leaves are listed, not a change; new content in an ignored file that was there is", (t) => {
  const c = cycle(t);

  c.built();
  writeFileSync(join(c.repo, ".git", "info", "exclude"), ".cache/\n.envrc\n");
  writeFileSync(join(c.repo, ".envrc"), "export A=1\n");

  const cached = c.judge({ FAKE_JUDGE_WRITES: "cache" });

  assert.equal(cached.code, 0, JSON.stringify(cached));
  assert.deepEqual(c.sealed("verdict.json").newIgnored, [".cache/"]);

  rmSync(join(c.dir(), "verdict.json"));

  const planted = c.judge({ FAKE_JUDGE_WRITES: "envrc" });

  assert.equal(planted.code, 3);
  assert.ok(!existsSync(join(c.dir(), "verdict.json")));
  assert.match(c.events(), /"event":"judge-wrote","what":"files: \.envrc"/);
});

test("run from a subdirectory, the judge still sees its writes and keeps a quote by absolute path", (t) => {
  const c = cycle(t);
  const sub = join(c.repo, "docs");

  c.built();
  mkdirSync(sub);
  writeFileSync(join(c.repo, "notes.txt"), "mine\n");

  const quote = JSON.stringify({ path: join(c.repo, "a.txt"), line: 1, text: "hello world" });

  assert.equal(c.judge({ FAKE_JUDGE_QUOTE: quote }, "6", sub).data.criteria[0].verdict, "met");
  assert.equal(c.judge({ FAKE_JUDGE_WRITES: "untracked" }, "6", sub).code, 3);
  assert.match(c.events(), /"event":"judge-wrote","what":"files: planted\.txt"/);
});

test("writes inside an untracked repository of its own are seen", (t) => {
  const c = cycle(t);
  const lib = join(c.repo, "vendor", "lib");

  c.built();
  mkdirSync(lib, { recursive: true });
  git(lib, c.env, "init", "-q");
  writeFileSync(join(lib, "run.sh"), "echo ok\n");

  assert.equal(c.judge({ FAKE_JUDGE_WRITES: "nested" }).code, 3);
  assert.match(c.events(), /"event":"judge-wrote","what":"files: vendor\/lib\/"/);
});

test("git config the judge sets does not make lth's own git status run a command", (t) => {
  const c = cycle(t);
  const mark = join(c.home, "fsmonitor-ran");
  const script = join(c.home, "fsmonitor.sh");

  c.built();
  writeFileSync(script, `#!/bin/sh\ntouch ${mark}\n`, { mode: 0o755 });
  c.judge({ FAKE_JUDGE_WRITES: "fsmonitor", FAKE_JUDGE_MARK_SCRIPT: script });

  assert.ok(!existsSync(mark), "lth ran the fsmonitor command");
});

test("Claude's judge may read and run only the test commands, in its sandbox, and its run is read back", () => {
  const args = claude.judgeCommand({ system: "S", tests: ["npm test", "node --test"], model: "other" });

  assert.ok(args.includes("--tools=Read,Grep,Glob,Bash"));
  assert.ok(!args.includes("--safe-mode"), "safe mode would turn lathe's read hook off");
  assert.ok(args.includes("--setting-sources="), "no user, project or local settings");

  const given = JSON.parse(args.find((a) => a.startsWith("--settings="))!.slice(11));

  assert.match(given.hooks.PreToolUse[0].hooks[0].command, /bin\/lth\.js['"]? hook pre-tool$/);
  assert.equal(given.hooks.PreToolUse[0].hooks[0].onFailure, "block");
  assert.match(given.hooks.PreToolUse[0].matcher, /Read/);

  const rules = args.indexOf("--allowedTools");

  assert.deepEqual(
    args.slice(rules + 1, rules + 6),
    ["Read", "Grep", "Glob", "Bash(npm test:*)", "Bash(node --test:*)"],
    "one argument per rule",
  );
  assert.match(args[rules + 6]!, /^--/);
  assert.ok(args.some((a) => a.startsWith("--settings=") && JSON.parse(a.slice(11)).sandbox.allowUnsandboxedCommands === false));
  assert.ok(args.includes("--model=other"));
  assert.ok(!args.some((a) => a.startsWith("--tools=") && /Write|Edit/.test(a)), "no tool that writes");
  assert.ok(claude.judgeCommand({ system: "S", tests: [] }).includes("--tools=Read,Grep,Glob"));

  const stream = [
    { type: "assistant", message: { content: [{ type: "tool_use", id: "a", name: "Bash", input: { command: "npm test" } }] } },
    { type: "assistant", message: { content: [{ type: "tool_use", id: "b", name: "Read", input: { file_path: "x" } }] } },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "a", content: "ok 1" }] } },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "b", content: "file text" }] } },
    { type: "assistant", message: { content: [{ type: "tool_use", id: "c", name: "Bash", input: { command: "npm test" } }] } },
    {
      type: "user",
      message: { content: [{ type: "tool_result", tool_use_id: "c", is_error: true, content: "This command requires approval" }] },
    },
    // A failing run whose own output says "denied" ran: only Claude Code's refusal means it did not.
    { type: "assistant", message: { content: [{ type: "tool_use", id: "d", name: "Bash", input: { command: "npm test" } }] } },
    {
      type: "user",
      message: { content: [{ type: "tool_result", tool_use_id: "d", is_error: true, content: "✖ a read of .env is denied\nℹ fail 1" }] },
    },
    { type: "assistant", message: { content: [{ type: "tool_use", id: "e", name: "Bash", input: { command: "npm test | tail" } }] } },
    {
      type: "user",
      message: {
        content: [
          {
            type: "tool_result",
            tool_use_id: "e",
            is_error: true,
            content: "Claude requested permissions to use Bash, but you haven't granted it yet.",
          },
        ],
      },
    },
    { type: "result", result: '{"criteria":[]}' },
  ]
    .map((e) => JSON.stringify(e))
    .join("\n");

  assert.deepEqual(claude.judgeRun(stream + "\nnot json"), {
    answer: '{"criteria":[]}',
    commands: [
      { command: "npm test", output: "ok 1" },
      { command: "npm test", output: "This command requires approval", refused: true },
      { command: "npm test", output: "✖ a read of .env is denied\nℹ fail 1" },
      { command: "npm test | tail", output: "Claude requested permissions to use Bash, but you haven't granted it yet.", refused: true },
    ],
  });
});

const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

test("what the judge leaves running is stopped when it exits: nothing it writes later reaches the checkout", async (t) => {
  const c = cycle(t);

  c.built();

  const before = readFileSync(join(c.repo, "a.txt"), "utf8");
  const r = c.judge({ FAKE_AGENT_LEAVES: "800" });

  assert.equal(r.code, 0, JSON.stringify(r));
  await pause(1500);
  assert.equal(readFileSync(join(c.repo, "a.txt"), "utf8"), before);
});

test("a judge out of time is stopped with what it started, and lth answers within its time limit", async (t) => {
  const c = cycle(t);

  c.built();

  const before = readFileSync(join(c.repo, "a.txt"), "utf8");
  const started = Date.now();
  const r = c.judge({ FAKE_AGENT: "slow", FAKE_AGENT_LEAVES: "1500", LTH_JUDGE_TIMEOUT_MS: "1000" });

  assert.notEqual(r.code, 0);
  assert.match(r.error ?? JSON.stringify(r), /did not finish in time/);
  assert.ok(Date.now() - started < 3000, `took ${Date.now() - started} ms`);
  await pause(2000);
  assert.equal(readFileSync(join(c.repo, "a.txt"), "utf8"), before);
});

test("the unblock's preview shows what blocked the task: a judge that changed the checkout, not an older verdict", (t) => {
  const c = cycle(t);

  c.built();
  c.judge({ FAKE_JUDGE_VERDICT: "not met" });
  c.judge({ FAKE_JUDGE_VERDICT: "not met" });
  c.judge({ FAKE_JUDGE_WRITES: "untracked" });
  rmSync(join(c.repo, "planted.txt"), { force: true });

  assert.equal(c.state().state, "blocked");

  const preview = c.move("6", "built");

  assert.equal(preview.data.found.event, "judge-wrote");
  assert.match(preview.data.found.what, /planted\.txt/);
});

const statusIgnored = (repo: string, env: NodeJS.ProcessEnv) =>
  git(repo, env, "status", "--porcelain", "--ignored", "--untracked-files=all");

test("the agent's own folder that a judge run created is removed, recorded, and named in the verdict", (t) => {
  const c = cycle(t);

  c.built();

  const before = statusIgnored(c.repo, c.env);
  const r = c.judge({ FAKE_JUDGE_WRITES: "sandbox" });

  assert.equal(r.code, 0, JSON.stringify(r));
  assert.equal(statusIgnored(c.repo, c.env), before);
  assert.ok(!existsSync(join(c.repo, ".claude")));
  assert.deepEqual(r.data.removed, [".claude"]);
  assert.match(c.events(), /"event":"judge-removed","what":\[".claude"\]/);
});

test("a new .claude/ holding more than the sandbox's scratch counts as a write, named, and the checkout is left as found", (t) => {
  const c = cycle(t);

  c.built();

  const before = statusIgnored(c.repo, c.env);
  const r = c.judge({ FAKE_JUDGE_WRITES: "sandbox-planted" });

  assert.equal(r.code, 3, JSON.stringify(r));
  assert.match(c.events(), /"event":"judge-wrote","what":"files: \.claude\/settings\.json"/);
  assert.doesNotMatch(c.events(), /judge-wrote[^\n]*cc-writes/, "the scratch is not a write");
  assert.ok(!existsSync(join(c.repo, ".claude")));
  assert.equal(statusIgnored(c.repo, c.env), before);
});

test("the agent's own folder that was there before the judge is never touched", (t) => {
  const c = cycle(t);

  c.built();
  mkdirSync(join(c.repo, ".claude"));
  writeFileSync(join(c.repo, ".claude", "settings.json"), "{}\n");

  const r = c.judge({ FAKE_JUDGE_WRITES: "sandbox" });

  assert.equal(readFileSync(join(c.repo, ".claude", "settings.json"), "utf8"), "{}\n");
  assert.ok(existsSync(join(c.repo, ".claude", ".cc-writes", "x")), "what it left inside stays");
  assert.equal(r.data?.removed, undefined);
  assert.doesNotMatch(c.events(), /judge-removed/);
});

test("the agent's own folder made by a command run in a folder of the repo is removed too", (t) => {
  const c = cycle(t);

  c.built();
  mkdirSync(join(c.repo, "pkg"));
  writeFileSync(join(c.repo, "pkg", "index.js"), "\n");
  git(c.repo, c.env, "add", "pkg");
  git(c.repo, c.env, "commit", "-qm", "test: a package");

  const before = statusIgnored(c.repo, c.env);
  const r = c.judge({ FAKE_JUDGE_WRITES: "sandbox-sub" });

  assert.equal(r.code, 0, JSON.stringify(r));
  assert.equal(statusIgnored(c.repo, c.env), before);
  assert.deepEqual(r.data.removed, ["pkg/.claude"]);
});

test("a sandbox folder lth cannot remove is a change the judge made, not a crash", (t) => {
  const c = cycle(t);

  c.built();

  const r = c.judge({ FAKE_JUDGE_WRITES: "sandbox-locked" });

  // Writable again at once, so the test's folder can be removed after it.
  chmodSync(join(c.repo, ".claude", ".cc-writes"), 0o700);

  assert.equal(r.code, 3, JSON.stringify(r));
  assert.match(c.events(), /"event":"judge-wrote","what":"files: \.claude\/\.cc-writes\/x"/);
});

test("a folder above the agent's own one that became a link is not followed: nothing outside the checkout is removed", (t) => {
  const checkout = tempDir(t);
  const outside = tempDir(t);

  git(checkout, process.env, "init", "-q");
  mkdirSync(join(outside, ".claude"));
  writeFileSync(join(outside, ".claude", "keep"), "x\n");
  symlinkSync(outside, join(checkout, "pkg"));

  // As if git had listed pkg/.claude/ as new, and pkg became a link to another folder afterwards.
  const listed = new Map([["pkg/.claude/.cc-writes/x", { kind: "??" }]]);
  const { removed } = removeLeftovers(checkout, [".claude"], new Map(), new Set(), listed);

  assert.deepEqual(removed, []);
  assert.ok(existsSync(join(outside, ".claude", "keep")));
});

test("a planted file is a write even when git lists the agent's folder whole, and a new file or link of its name is one too", (t) => {
  const checkout = tempDir(t);

  git(checkout, process.env, "init", "-q");
  mkdirSync(join(checkout, ".claude", ".cc-writes"), { recursive: true });
  writeFileSync(join(checkout, ".claude", ".cc-writes", "x"), "x\n");
  writeFileSync(join(checkout, ".claude", "settings.json"), "{}\n");

  // Ignored as a whole: git gives one entry for the folder, none for what is in it.
  const whole = removeLeftovers(checkout, [".claude"], new Map(), new Set(), new Map([[".claude/", { kind: "!!" }]]), [".cc-writes"]);

  assert.deepEqual(whole, { removed: [".claude"], wrote: [".claude/settings.json"] });
  assert.ok(!existsSync(join(checkout, ".claude")));

  writeFileSync(join(checkout, ".claude"), "not a folder\n");

  const file = removeLeftovers(checkout, [".claude"], new Map(), new Set(), new Map([[".claude", { kind: "??" }]]), [".cc-writes"]);

  assert.deepEqual(file, { removed: [".claude"], wrote: [".claude"] });

  mkdirSync(join(checkout, ".claude", ".cc-writes"), { recursive: true });
  writeFileSync(join(checkout, ".claude", ".cc-writes", "x"), "x\n");

  const scratch = removeLeftovers(checkout, [".claude"], new Map(), new Set(), new Map([[".claude/.cc-writes/x", { kind: "??" }]]), [
    ".cc-writes",
  ]);

  assert.deepEqual(scratch, { removed: [".claude"], wrote: [] }, "the scratch alone is no write");
});

test("an agent folder git lists whole that cannot be read through is left, and counts as a write", (t) => {
  const checkout = tempDir(t);
  const locked = join(checkout, ".claude", "locked");

  git(checkout, process.env, "init", "-q");
  mkdirSync(locked, { recursive: true });
  writeFileSync(join(checkout, ".claude", "settings.json"), "{}\n");
  chmodSync(locked, 0o300);

  const r = removeLeftovers(checkout, [".claude"], new Map(), new Set(), new Map([[".claude/", { kind: "!!" }]]), [".cc-writes"]);

  // Readable again before the test's folder is removed.
  chmodSync(locked, 0o700);
  assert.deepEqual(r, { removed: [], wrote: [".claude"] });
});

test("an agent folder whose removal fails part way names each planted file once", (t) => {
  const checkout = tempDir(t);
  const ro = join(checkout, ".claude", "ro");

  git(checkout, process.env, "init", "-q");
  mkdirSync(ro, { recursive: true });
  writeFileSync(join(ro, "f"), "x\n");
  writeFileSync(join(checkout, ".claude", "settings.json"), "{}\n");
  chmodSync(ro, 0o500);

  const listed = new Map([
    [".claude/ro/f", { kind: "??" }],
    [".claude/settings.json", { kind: "??" }],
  ]);
  const r = removeLeftovers(checkout, [".claude"], new Map(), new Set(), listed, [".cc-writes"]);

  chmodSync(ro, 0o700);
  assert.deepEqual(r.removed, []);
  assert.equal(new Set(r.wrote).size, r.wrote.length, JSON.stringify(r.wrote));
});

test("an agent folder another run removed first is no write of this run (#191)", (t) => {
  const checkout = tempDir(t);

  git(checkout, process.env, "init", "-q");

  // Listed whole after the run, then gone before this run removes it: the other run's clean-up won the race.
  const listed = new Map([[".claude/", { kind: "!!" }]]);
  const r = removeLeftovers(checkout, [".claude"], new Map(), new Set(), listed, [".cc-writes"], true);

  assert.deepEqual(r, { removed: [], wrote: [] });

  // With no other run live, no one else could have removed it: a write (S3-1).
  assert.deepEqual(removeLeftovers(checkout, [".claude"], new Map(), new Set(), listed, [".cc-writes"], false), {
    removed: [],
    wrote: [".claude"],
  });

  // A name lth cannot decode is not the one it looked up: never taken as gone (S3-1).
  const undecoded = new Map([["x\uFFFD/.claude/", { kind: "!!" }]]);

  assert.deepEqual(removeLeftovers(checkout, [".claude"], new Map(), new Set(), undecoded, [".cc-writes"], true), {
    removed: [],
    wrote: ["x\uFFFD/.claude"],
  });
});

test("an agent folder that cannot be read for a permission is not taken as removed by another run: it is a write (S2-1)", (t) => {
  const checkout = tempDir(t);
  const sub = join(checkout, "sub");

  git(checkout, process.env, "init", "-q");
  mkdirSync(join(sub, ".claude"), { recursive: true });
  writeFileSync(join(sub, ".claude", "settings.json"), "{}\n");
  chmodSync(sub, 0o600);

  const r = removeLeftovers(checkout, [".claude"], new Map(), new Set(), new Map([["sub/.claude/", { kind: "!!" }]]), [".cc-writes"], true);

  chmodSync(sub, 0o700);
  assert.deepEqual(r, { removed: [], wrote: ["sub/.claude"] });
});
