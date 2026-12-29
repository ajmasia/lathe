import { test } from "node:test";
import assert from "node:assert/strict";
import { uiFiles, uiPaths, uiSetProblem } from "../src/ui.ts";
import { resumeTask } from "../src/work.ts";
import { call, cycle } from "./harness.ts";
import { git } from "./helpers.ts";

test("by default, components, markup, styles and templates are the interface, and plain code is not", () => {
  const ui = [
    "App.tsx",
    "src/pages/home.jsx",
    "src/Card.vue",
    "src/Card.svelte",
    "styles/main.css",
    "styles/main.scss",
    "public/index.html",
    "src/components/card/logic.ts",
    "app/templates/mail.erb",
  ];

  assert.deepEqual(uiFiles([...ui, "src/server.ts", "README.md", "test/componentry.ts"]), ui);
});

test("ui.paths takes the default set's place, and lth resume says whether the task's change touches the interface", (t) => {
  const c = cycle(t);

  c.start();

  const ui = () => call(() => resumeTask("6", c.repo)).data.ui;

  assert.deepEqual(ui(), { touched: false, files: [] }, "nothing changed yet");

  c.commit("server.ts", "x\n");
  assert.equal(ui().touched, false);

  c.commit("page.tsx", "x\n");
  assert.deepEqual(ui(), { touched: true, files: ["page.tsx"] });

  c.config("ui.paths", "views/**, *.{ts,js}");
  assert.deepEqual(uiPaths(c.repo), ["views/**", "*.{ts,js}"]);
  assert.deepEqual(ui(), { touched: true, files: ["server.ts"] });

  c.config("ui.paths", "");
  assert.deepEqual(ui().files, ["page.tsx"], "an empty value gives the default set back");
});

test("lth resume still answers when what the task changes cannot be told", (t) => {
  const c = cycle(t);

  c.start();
  git(c.repo, c.env, "switch", "-q", "main");
  git(c.repo, c.env, "branch", "-q", "-D", c.state().branch);

  const r = call(() => resumeTask("6", c.repo));

  assert.equal(r.code, 0);
  assert.equal(r.data.ui, undefined);
  assert.ok(r.data.uiProblem);
});

test("a ui setting lathe would never read is refused", () => {
  assert.equal(uiSetProblem(false, "ui.paths"), undefined);
  assert.equal(uiSetProblem(false, "commands.test"), undefined);

  for (const [user, key] of [
    [true, "ui.paths"],
    [false, "ui"],
    [false, "ui.path"],
    [false, "ui.paths.web"],
  ] as const)
    assert.ok(uiSetProblem(user, key), key);
});
