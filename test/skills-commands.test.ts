import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { lth, tempDir } from "./helpers.ts";

const root = join(import.meta.dirname, "..");

const skills = join(root, "skills");

/** Every text that names lth commands to an agent: each skill and the repo's agent instructions. */
const docs = () => [
  ...readdirSync(skills).map((name) => ({ name, text: readFileSync(join(skills, name, "SKILL.md"), "utf8") })),
  { name: "AGENTS.md", text: readFileSync(join(root, "AGENTS.md"), "utf8") },
];

/** Every `lth …` a skill names in inline code. */
const named = (text: string) => [...text.matchAll(/`(lth [^`]+)`/g)].map((m) => m[1]!);

/** The usage forms of every command, one per `|` alternative: `lth work push [--force]`, … */
const forms = (t: Parameters<typeof tempDir>[0]) =>
  (lth(tempDir(t), { PATH: process.env.PATH }, "help").json.data.commands as { usage: string }[]).flatMap((c) =>
    c.usage.split(/ \| (?=lth )/),
  );

/** The usage form a skill's command belongs to: its command and first word (a subcommand, unless an argument or a flag). */
function formOf(all: string[], command: string) {
  const [, verb, first] = command.split(" ");

  // A bare first word is a subcommand: it must be one, never matched to the verb's other forms.
  if (first && !first.startsWith("<") && !first.startsWith("-"))
    return all.find((f) => f === `lth ${verb} ${first}` || f.startsWith(`lth ${verb} ${first} `));

  return all.find((f) => f.startsWith(`lth ${verb} `) || f === `lth ${verb}`);
}

test("every lth command a skill or AGENTS.md names is one lth has, with its flags on that same command", (t) => {
  const all = forms(t);

  for (const { name, text } of docs()) {
    for (const command of named(text)) {
      const form = formOf(all, command);

      assert.ok(form, `${name}: ${command}`);

      for (const flag of command.match(/--[a-z-]+/g) ?? [])
        assert.match(form, new RegExp(`${flag}(?![a-z-])`), `${name}: ${flag} is not a flag of ${form}`);
    }
  }
});

test("a flag a skill or AGENTS.md names on its own is a flag of some lth command", (t) => {
  const all = forms(t).join(" ");

  for (const { name, text } of docs()) {
    for (const m of text.matchAll(/`(--[a-z-]+)[^`]*`/g)) {
      assert.match(all, new RegExp(`${m[1]!}(?![a-z-])`), `${name}: ${m[1]}`);
    }
  }
});

test("a flag of another command, or a subcommand lth does not have, is caught", (t) => {
  const all = forms(t);

  assert.equal(formOf(all, "lth pr merge <id>"), undefined);
  assert.equal(formOf(all, "lth work finish <id>"), undefined);
  assert.equal(formOf(all, "lth pr check <id>"), undefined, "a subcommand cut short");

  assert.ok(!formOf(all, "lth work report --approve <hash>")!.includes("--approve"));
  assert.ok(formOf(all, "lth work close <id> --approve <hash>")!.includes("--approve"));
  assert.ok(!formOf(all, "lth work start <id> --summary-file x")!.includes("--summary-file"));
});

test("AGENTS.md names lathe's workflow, its commands and skills, and not ai-rig's", () => {
  const text = readFileSync(join(root, "AGENTS.md"), "utf8");
  const commands = named(text);

  for (const verb of ["lth work start", "lth resume", "lth status"])
    assert.ok(
      commands.some((c) => c.startsWith(verb)),
      `AGENTS.md does not name \`${verb}\``,
    );

  for (const skill of readdirSync(skills)) assert.match(text, new RegExp(`\`lth-${skill}\``), `AGENTS.md does not name lth-${skill}`);

  assert.doesNotMatch(text, /ai-rig|\brig\b|\.rig\//);
});

test("the deliver skill classifies a CI failure before fixing it: stale base, red on the base, flaky, then this change", () => {
  const deliver = readFileSync(join(skills, "deliver", "SKILL.md"), "utf8");
  const order = ["`stale-base`", "`red-on-base`", "--rerun", "`red-after-rerun`", "Caused by this change: the fix loop"].map((s) =>
    deliver.indexOf(s),
  );

  assert.ok(
    order.every((at) => at >= 0),
    "every step is named",
  );
  assert.deepEqual(
    order,
    [...order].sort((a, b) => a - b),
    "in this order",
  );
});

test("the deliver skill counts a stale-base rebase toward the CI loop's limit", () => {
  const deliver = readFileSync(join(skills, "deliver", "SKILL.md"), "utf8");
  const limit = deliver.split("\n").find((l) => /Stop after three/.test(l)) ?? "";

  assert.match(limit, /`stale-base`/, "the limit names the rebase");
});

test("the user talks only to the orchestrating session: the grill runs there, and a task session asks the user nothing", () => {
  const read = (name: string) => readFileSync(join(skills, name, "SKILL.md"), "utf8");
  const orchestrate = read("orchestrate");
  const start = orchestrate.slice(orchestrate.indexOf("## 1."), orchestrate.indexOf("## 2."));

  assert.ok(
    start.indexOf("grill skill") >= 0 && start.indexOf("grill skill") < start.indexOf("`lth work open <id>`"),
    "aligned before its session opens",
  );
  assert.match(orchestrate, /only session the user talks to/);
  assert.match(orchestrate, /`delivered: false`/, "what a message left in the inbox means");
  assert.match(orchestrate, /`pullRequest`/, "delivered from the hand-over");
  assert.match(
    orchestrate,
    /- `stalled`:[^\n]*\n(?: {4}.*\n)*? {4}.*`lth work send <id>`/,
    "a stalled task goes to the user, and back (#121)",
  );
  assert.match(read("grill"), /Never in a task's own worktree/);
  assert.match(read("build"), /never asks\s+the user anything/);
  assert.match(read("build"), /## Pull request/);
});

test("a task session publishes through lth comment and lth issue create; the orchestrate skill shows its publications and sums up milestones", () => {
  const read = (name: string) => readFileSync(join(skills, name, "SKILL.md"), "utf8");
  const build = read("build");
  const handover = build.slice(build.indexOf("## 5. In a task session"));
  const orchestrate = read("orchestrate");

  assert.match(handover, /`lth comment <n>/);
  assert.match(handover, /`lth issue create/);
  assert.match(handover, /`publication`/, "the result comes back to the session");
  assert.doesNotMatch(build, /fenced block/, "no text to publish is carried in the work file any more");
  assert.match(orchestrate, /`lth work publish <id> <n> --approve <hash>`/);
  assert.match(orchestrate, /`lth work publish <id> <n> --reject --file <file>`/);
  assert.match(orchestrate, /`progress`/, "milestones, apart from what waits");
  assert.match(orchestrate, /where it goes/, "the user sees a comment's issue, tracker and repo before approving it");
});

test("the orchestrate skill builds one task alone itself and starts tasks in parallel as sessions of their own, checking each hand-back with lth (ADR 0020)", () => {
  const orchestrate = readFileSync(join(skills, "orchestrate", "SKILL.md"), "utf8");
  const start = orchestrate.slice(orchestrate.indexOf("## 1. Start a task"), orchestrate.indexOf("## 1b."));
  const handBack = orchestrate.slice(orchestrate.indexOf("## 1b."), orchestrate.indexOf("## 2."));

  assert.match(orchestrate, /ADR 0020/);
  assert.match(start, /One task alone[\s\S]*`lth work start <id>`, without a\s+worktree/);
  assert.match(start, /builds nothing itself/, "while tasks run in parallel, the coordinating session only coordinates");
  assert.match(start, /a session of its own: a tmux window inside tmux, a background session outside/);
  assert.match(start, /`--launcher subagent`[\s\S]*brief/, "a subagent stays available");
  assert.doesNotMatch(start, /unset it is `subagent`/);
  assert.match(handBack, /`lth resume <id>` and\s+`lth work report <id>`/, "checked with lth before acting");
  assert.match(handBack, /continuing that subagent with a message/);
  assert.match(handBack, /`pending`[\s\S]*`lth work publish <id> <n>`/, "what it left to publish is shown to the user");
  assert.match(handBack, /rebase/);
  assert.match(handBack, /stale/);
  assert.match(
    handBack,
    /no longer has: `lth work open <id> --launcher subagent`/,
    "a lost subagent gets a new brief, not a session of its own",
  );
  assert.match(
    orchestrate,
    /show the user the list; `--stop` stops the task's window session\s+and this session's, and is run only with their OK/,
    "nothing is stopped without the user seeing it",
  );

  // An answer and a CI failure reach a subagent by a message, not only through lth's inbox.
  const answer = orchestrate.slice(orchestrate.indexOf("## 3."), orchestrate.indexOf("## 4."));
  const deliver = orchestrate.slice(orchestrate.indexOf("## 4."), orchestrate.indexOf("## 5."));

  assert.match(answer, /subagent[\s\S]*continue[\s\S]*message/);
  assert.match(deliver, /`lth work send <id> --ci`[\s\S]*for a subagent, continue it/);
});
