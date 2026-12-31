import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { repoConfigFile } from "../src/settings.ts";
import { routeNote, routing, skillsFor } from "../src/route.ts";
import { CAP, startContext } from "../src/session-start.ts";
import { REPO_ID } from "./harness.ts";
import { orchestrator } from "./harness-orchestrate.ts";
import { git, tempDir } from "./helpers.ts";

const root = join(import.meta.dirname, "..");
const cli = join(root, "bin", "lth.js");

/** Messages that ask for work on an issue, by the skill they go through. */
const ASKS: Record<string, string[]> = {
  "lth-grill": [
    "start 42",
    "Start #42, please",
    "please start issue 42",
    "can you start working on 42?",
    "ok, let's grill issue 42",
    "Hi! Refine 42",
    "fix issue 42",
    "start with 42",
    "start with issue 2",
    "start 43 once 42 is merged",
    "empieza con la 42",
    "comienza con la 42",
    "empieza por la 42",
    "empieza a trabajar en la 42",
    "vamos con la 42",
    "aclara la 42",
    "aclara la #2",
    "start 43 on top of 42",
    "once 41 is merged, start 42",
    "empieza la 42",
    "Empieza la issue #42 y dime algo",
    "vale, arranca la 42",
    "¿puedes empezar la 42?",
    "quiero que empieces la 42",
    "alinea la 42",
    "hagamos el grill de la 42",
    "ponte con la 42",
    "arregla la issue 42",
  ],
  "lth-build": [
    "build 42",
    "let’s build issue 42",
    "go ahead and implement #42",
    "construye la 42",
    "implementa la tarea 42",
    "vamos a construir la 42",
    "start building 42",
    "start to build 42",
    "empieza a construir la 42",
  ],
  "lth-split": ["split 40", "slice issue 40 into child issues", "divide la 40", "¿podrías dividir la 40?"],
  "lth-orchestrate": [
    "41, 42 and 43 in parallel",
    "start 41, 42 and 43",
    "start 41, 42, and 43 in parallel",
    "in parallel, build 41 and 42",
    "start 43 in parallel",
    "run #3 in parallel",
    "can you run 41 and 42 in parallel?",
    "¿puedes hacer la 41 y la 42 en paralelo?",
    "empieza con la 41 y la 42",
    "la 41, la 42 y la 43 en paralelo",
    "arranca la 41 y la 42 a la vez",
    "lanza la 41, la 42 y la 43 en paralelo",
  ],
  "lth-deliver": [
    "deliver 42",
    "open the PR of 42",
    "open a pull request for #42",
    "merged 42",
    "42 is merged",
    "I've merged #42",
    "I just merged 42",
    "I've just merged 42",
    "42 was just merged",
    "acabo de mergear la 42",
    "close 42",
    "entrega la 42",
    "abre la pull request de la 42",
    "abre la PR de 42",
    "mergeada la 42",
    "ya está mergeada la 42",
    "la 42 está mergeada",
    "he mergeado la 42",
    "cierra la 42",
  ],
};

/** Messages that ask for no such work: answers, questions, other numbers, other people's words. */
const NOTHING = [
  "",
  "yes",
  "sí",
  "fix C1-2",
  "fix 1 and 2",
  "arregla la 2",
  "do 1 and 2",
  "haz la 1 y la 2",
  "build utf-8 support",
  "implement SHA-256 for the checksums",
  "fix UTF-16",
  "start PD-81175",
  "run 3 in parallel",
  "start 3 in parallel",
  "start with 2",
  "start with 1 and 2",
  "empieza con la 2",
  "clarify 2",
  "aclara la 2",
  "aclara la 1 y la 2",
  "vamos con la 2",
  "can 41 and 42 run in parallel?",
  "merged",
  "start",
  "empieza",
  "start the server",
  "start 42 workers",
  "build 3 tests",
  "start at 8:30",
  "wait 42 seconds",
  "divide 40 by 2",
  "don't start 42",
  "no empieces la 42",
  "did you start 42?",
  "how do I build 42?",
  "where is 42?",
  "¿cómo va la 42?",
  "¿por qué empezaste la 42?",
  "is 42 merged?",
  "42 is merged?",
  "42 is not merged",
  "la 42 no está mergeada",
  "why did 41 and 42 run in parallel?",
  "the build of 42 failed",
  "build #42 failed",
  "restart 42",
  'the button says "start 42"',
  "what does `start 42` do?",
  "look at this:\n```\nstart 42\n```",
  "> start 42\nno",
  "<notice>\nstart 42\n</notice>",
  "/lth-build 42",
  "/lth-orchestrate start 41, 42 and 43",
];

test("a message asking for work on an issue, in English or Spanish, goes to its skill", () => {
  for (const [skill, messages] of Object.entries(ASKS))
    for (const message of messages) assert.deepEqual(skillsFor(message), [skill], message);
});

test("a message that asks for more than one step names each skill, in order", () => {
  assert.deepEqual(skillsFor("42 is merged, start 43"), ["lth-deliver", "lth-grill"]);
  assert.deepEqual(skillsFor("mergeada la 42; arranca la 43 y la 44 en paralelo"), ["lth-deliver", "lth-orchestrate"]);
});

test("a message that asks for no such work goes to no skill, and a skill typed by name is left alone", () => {
  for (const message of NOTHING) assert.deepEqual(skillsFor(message), [], message);
});

test("another tracker's ids are read as issues only where the repo has such a tracker", (t) => {
  for (const message of ["start PD-81175", "arregla la 86c1ab2cd", "empieza con la PD-81175"]) {
    assert.deepEqual(skillsFor(message, true), ["lth-grill"], message);
    assert.deepEqual(skillsFor(message), [], message);
  }

  for (const message of ["implement SHA-256 for the checksums", "fix UTF-16"]) assert.deepEqual(skillsFor(message, true), [], message);

  const o = orchestrator(t);

  assert.equal(routeNote(o.repo, "start PD-81175"), undefined, "GitHub has no such ids");
  o.config("tracker", "clickup");
  assert.match(routeNote(o.repo, "start PD-81175") ?? "", /lth-grill/);
});

test("a very long message is judged fast", () => {
  const started = performance.now();

  for (const piece of ["<a> ", "start ", "please ", "42, ", "``` ", "start 42, "]) skillsFor(piece.repeat(50_000));

  assert.ok(performance.now() - started < 2000);
});

test("the routing names every skill lathe installs", () => {
  for (const skill of readdirSync(join(root, "skills"))) assert.match(routing(), new RegExp(`\\blth-${skill}\\b`));
});

test("a session is routed in a repo with lathe's config, not in a task's own session nor elsewhere", (t) => {
  const o = orchestrator(t);

  o.start("6");

  const main = startContext(o.repo) ?? "";

  assert.ok(main.includes(routing()));
  assert.match(main, /name the skill/i);
  assert.match(routeNote(o.repo, "empieza la 42") ?? "", /lth-grill/);
  assert.equal(routeNote(o.repo, "yes"), undefined);

  const own = startContext(o.wt("6")) ?? "";

  assert.match(own, /task #6/);
  assert.equal(own.includes(routing()), false);
  assert.equal(routeNote(o.wt("6"), "start 42"), undefined);

  assert.equal(startContext(tempDir(t)), undefined, "no repo");

  rmSync(repoConfigFile(REPO_ID));
  assert.equal(startContext(o.repo), undefined, "a repo without lathe's config");
  assert.equal(routeNote(o.repo, "start 42"), undefined);
});

test("on a task's branch in the main checkout a session gets both, within the cap", (t) => {
  const o = orchestrator(t);

  o.start("6");
  writeFileSync(join(o.dir("6"), "work.md"), `# 6\n\n## Criteria\n\n${`- [ ] ${"long ".repeat(50)}\n`.repeat(40)}`);

  const branch = o.state("6").branch;

  spawnSync("git", ["worktree", "remove", "--force", o.wt("6")], { cwd: o.repo });
  git(o.repo, process.env, "checkout", "-q", branch);

  const context = startContext(o.repo) ?? "";

  assert.match(context, /task #6/);
  assert.match(context, /\(cut\)/);
  assert.ok(context.includes(routing()));
  assert.ok(Buffer.byteLength(context) <= CAP, `${Buffer.byteLength(context)} bytes`);
});

test("the prompt's hook answers with the reminder, and with nothing for any other message", (t) => {
  const o = orchestrator(t);

  const prompt = (text: unknown) => {
    const r = spawnSync(process.execPath, [cli, "hook", "prompt-submit"], {
      env: process.env,
      input: JSON.stringify({ cwd: o.repo, session_id: "s1", prompt: text }),
      encoding: "utf8",
    });

    assert.equal(r.status, 0);

    return r.stdout;
  };

  assert.match(JSON.parse(prompt("build 42")).hookSpecificOutput.additionalContext, /lth-build/);

  for (const other of ["yes", "/lth-build 42", undefined, 42]) assert.equal(prompt(other), "");
});
