import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { LthError } from "../src/output.ts";
import {
  allowedMoves,
  branchFor,
  criteriaOf,
  isLthOwned,
  moveTask,
  readState,
  section,
  STATES,
  taskId,
  writeState,
  type State,
  type TaskState,
} from "../src/task.ts";
import { tempDir } from "./helpers.ts";

const ALLOWED: [State, State][] = [
  ["new", "aligned"],
  ["aligned", "building"],
  ["building", "built"],
  ["built", "delivering"],
  ["built", "building"],
  ["delivering", "in_review"],
  ["delivering", "building"],
  ["in_review", "done"],
  ["in_review", "building"],
  ...(["new", "aligned", "building", "built", "delivering", "in_review"] as State[]).map((s): [State, State] => [s, "blocked"]),
];

const task = (state: State, before?: State): TaskState => ({
  issue: "8",
  title: "Task state",
  url: "u",
  branch: "feat/8-task-state",
  base: "main",
  state,
  ...(before ? { before } : {}),
  updatedAt: "t",
});

test("every allowed move is taken and logged; every other move is refused naming the allowed ones", (t) => {
  for (const from of STATES) {
    for (const to of STATES) {
      if (from === "blocked") continue;

      const dir = tempDir(t);

      writeState(dir, task(from));

      const allowed = ALLOWED.some(([a, b]) => a === from && b === to);

      if (allowed) {
        assert.equal(moveTask(dir, to).state, to, `${from} -> ${to}`);
        assert.match(readFileSync(join(dir, "events.jsonl"), "utf8"), new RegExp(`"from":"${from}","to":"${to}"`));
      } else {
        assert.throws(
          () => moveTask(dir, to),
          (e: unknown) => e instanceof LthError && e.code === 3,
          `${from} -> ${to} should be refused`,
        );
        assert.equal(readState(dir)!.state, from);
      }
    }
  }
});

test("a blocked task returns only to where it came from", (t) => {
  const dir = tempDir(t);

  writeState(dir, task("building"));
  moveTask(dir, "blocked");

  assert.deepEqual(allowedMoves("blocked", "building"), ["building"]);
  assert.throws(() => moveTask(dir, "built"), /from blocked it can move to: building|cannot move from blocked to built/);
  assert.equal(moveTask(dir, "building").before, undefined);
});

test("done is final and an unknown state is refused", (t) => {
  const dir = tempDir(t);

  writeState(dir, task("done"));

  assert.throws(
    () => moveTask(dir, "building"),
    (e: unknown) => e instanceof LthError && /done is final/.test(e.hint),
  );
  assert.throws(() => moveTask(dir, "shipped"), /unknown state/);
});

test("criteria come from the issue's Criteria section as unticked lines", () => {
  const body = "## What\nx\n\n## Criteria\n- [ ] One.\n- [x] Two, done.\n\n## Check\n- [ ] not a criterion";

  assert.deepEqual(criteriaOf(body), ["- [ ] One.", "- [ ] Two, done."]);
  assert.deepEqual(criteriaOf("no sections"), []);
});

test("a criterion wrapped over several lines is one criterion; an empty line, a list item or a heading ends it", () => {
  const body = [
    "## Criteria",
    "- [ ] One that goes",
    "  on here.",
    "- [ ] Two, lazily",
    "continued.",
    "",
    "Not part of two.",
    "- [x] Three.",
    "  * a sub-item is not part of three",
    "## Check",
    "- [ ] not a criterion",
  ].join("\n");

  assert.deepEqual(criteriaOf(body), ["- [ ] One that goes on here.", "- [ ] Two, lazily continued.", "- [ ] Three."]);
  assert.deepEqual(
    criteriaOf("## Criteria\n- [ ] The judge sees the fix for\n  #111 whole."),
    ["- [ ] The judge sees the fix for #111 whole."],
    "an issue number is not a heading",
  );
});

test("a branch name comes from the type label, the number and the title in ASCII", () => {
  assert.equal(branchFor("8", "Task state: start a task and resume it", ["type/feature"]), "feat/8-task-state-start-a-task-and-resume-it");
  assert.equal(branchFor("9", "Añadir canción ñandú", ["type/bug"]), "fix/9-anadir-cancion-nandu");
  assert.equal(branchFor("10", "!!!", []), "chore/10-task");
  assert.ok(branchFor("11", "word ".repeat(30), []).length <= "chore/11-".length + 40);
});

test("a task id that could climb out of the tasks folder is refused", () => {
  for (const bad of ["..", "../x", "a/b", "", ".hidden"]) assert.throws(() => taskId(bad), LthError, bad);

  assert.equal(taskId("PROJ-12"), "PROJ-12");
});

test("a section of the work file is read without its heading", () => {
  const work = "# t\n\n## Criteria\n\n- [x] a\n\n## Evidence\n\nran it\n";

  assert.equal(section(work, "Criteria"), "- [x] a");
  assert.equal(section(work, "Evidence"), "ran it");
  assert.equal(section(work, "Next"), "");
});

test("a task's state and any event log under lathe's state folder belong to lth; the work file does not", () => {
  const env = { HOME: "/home/u" };
  const tasks = "/home/u/.local/state/lth/repos/github.com/o/r/tasks/8";

  assert.ok(isLthOwned(`${tasks}/state.json`, "/", env));
  assert.ok(isLthOwned(`${tasks}/events.jsonl`, "/", env));
  assert.ok(isLthOwned("/home/u/.local/state/lth/repos/github.com/o/r/events.jsonl", "/", env));
  assert.ok(isLthOwned("../state.json", tasks + "/x", env));
  assert.ok(!isLthOwned(`${tasks}/work.md`, "/", env));
  assert.ok(!isLthOwned("/repo/state.json", "/", env));
});

test("template placeholders in the work file count as nothing written", () => {
  const work =
    "## Evidence\n\n<per criterion: the command and what it showed, or `not run` and why>\n\n## Next\n\n<the single next step>\n";

  assert.equal(section(work, "Evidence"), "");
  assert.equal(section(work, "Next"), "");
});

test("the write guard sees the same file through a link and in another letter case", (t) => {
  const home = tempDir(t);
  const env = { HOME: home };
  const tasks = join(home, ".local", "state", "lth", "repos", "g", "o", "r", "tasks", "8");
  const link = join(home, "link");

  mkdirSync(tasks, { recursive: true });
  symlinkSync(tasks, link);

  assert.ok(isLthOwned(join(link, "state.json"), "/", env));
  assert.ok(isLthOwned(join(tasks, "State.JSON"), "/", env));
  assert.ok(!isLthOwned(join(link, "work.md"), "/", env));
});

test("only the template's own placeholders are dropped; the agent's links and HTML lines stay", () => {
  const work = "## Evidence\n\n<https://github.com/o/r/actions/runs/123>\n<details>\n\n## Next\n\n<!-- not run: no browser -->\n";

  assert.equal(section(work, "Evidence"), "<https://github.com/o/r/actions/runs/123>\n<details>");
  assert.equal(section(work, "Next"), "<!-- not run: no browser -->");
});

test("a ## line inside a fenced block of a section is not a heading", () => {
  const work = "## Decisions\n\n- [blocking] file this issue?\n\n```markdown\n## What\nA bug.\n```\n\n## Summary\n\nDone.\n";

  assert.match(section(work, "Decisions"), /## What\nA bug\.\n```$/);
  assert.equal(section(work, "Summary"), "Done.");

  const quoted = "## Decisions\n\n- [blocking] post this?\n\n```markdown\n## Summary\nquoted\n```\n\n## Summary\n\nThe real one.\n";

  assert.equal(section(quoted, "Summary"), "The real one.", "a quoted heading does not start a section");
});
