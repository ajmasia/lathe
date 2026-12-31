import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { detect } from "../src/setup.ts";
import { git, isolatedEnv, makeRepo, tempDir } from "./helpers.ts";

const skills = join(import.meta.dirname, "..", "skills");

test("lth setup detect proposes worktree.setup from the tracked lockfile of the repo's package manager", (t) => {
  const env = isolatedEnv(tempDir(t));

  const propose = (names: string[], tracked = true) => {
    const repo = makeRepo(tempDir(t), env);

    for (const name of names) writeFileSync(join(repo, name), name.endsWith(".json") ? "{}" : "");

    if (tracked) git(repo, env, "add", ".");

    const { value, from } = detect(repo).proposals.find(({ key }) => key === "worktree.setup")!;

    assert.notEqual(from, "", "it says where it came from, or why there is none");

    return value;
  };

  assert.equal(propose(["package.json", "package-lock.json"]), "npm ci");
  assert.equal(propose(["package.json", "pnpm-lock.yaml"]), "pnpm install --frozen-lockfile");
  assert.equal(propose(["package.json", "yarn.lock"]), "yarn install --frozen-lockfile");
  assert.equal(propose(["package.json", "yarn.lock", ".yarnrc.yml"]), "yarn install --immutable");
  assert.equal(propose(["package.json", "bun.lock"]), "bun install --frozen-lockfile");

  assert.equal(propose(["package.json", "package-lock.json"], false), null, "a lockfile not tracked is not in a new worktree");
  assert.equal(propose(["package.json", "package-lock.json", "yarn.lock"]), null, "two package managers: the user says which");
  assert.equal(propose(["package.json"]), null);
});

test("lth setup detect proposes commands.test_changed for a jest or vitest test script, and none for any other", (t) => {
  const repo = makeRepo(tempDir(t), isolatedEnv(tempDir(t)));

  const propose = (script?: string) => {
    writeFileSync(join(repo, "package.json"), JSON.stringify({ scripts: script === undefined ? {} : { test: script } }));

    const { value, from } = detect(repo).proposals.find(({ key }) => key === "commands.test_changed")!;

    assert.notEqual(from, "", "it says where it came from, or why there is none");

    return value;
  };

  // Through the script, so its own options (a config, a folder) stay.
  const jest = "npm test -- --changedSince {base}";
  const vitest = "npm test -- --run --changed {base}";

  for (const script of [
    "jest",
    "jest --config jest.ci.js",
    "NODE_ENV=test npx jest src",
    "node --experimental-vm-modules node_modules/jest/bin/jest.js",
  ])
    assert.equal(propose(script), jest, script);

  for (const script of ["vitest", "vitest run --coverage", "cross-env CI=1 vitest run"]) assert.equal(propose(script), vitest, script);

  // Vitest refuses an option given twice.
  for (const script of ["vitest --run", "vitest --coverage --run=true"])
    assert.equal(propose(script), "npm test -- --changed {base}", script);

  for (const script of ["node --test", "mocha test/jest", "node --test test/vitest", "react-scripts test", "tsx test/jest.js"])
    assert.equal(propose(script), null, script);

  // Options added to the script would reach another command, or a run that never ends.
  for (const script of ["jest && eslint .", "jest; echo done", "vitest run | tee out", "jest --watch", "vitest watch"])
    assert.equal(propose(script), null, script);

  assert.equal(propose(), null, "no test script");
});

test("the setup skill names commands.test_changed, and the build skill runs it while working and the whole suite before built", () => {
  const text = (name: string) => readFileSync(join(skills, name, "SKILL.md"), "utf8").replace(/\s+/g, " ");
  const build = text("build");
  const working = build.slice(build.indexOf("## 2."), build.indexOf("## 3."));

  assert.match(text("setup"), /`commands\.test_changed`[^.]*jest or vitest/);
  assert.match(working, /`testChanged`/);
  assert.match(working, /without one, the whole suite/i);
  assert.ok(working.indexOf("`testChanged`") < working.indexOf("run the whole suite with `lth test <id>`"));
});

test("the setup skill proposes worktree.setup, and orchestrate reads its result instead of installing dependencies by hand", () => {
  const text = (name: string) => readFileSync(join(skills, name, "SKILL.md"), "utf8").replace(/\s+/g, " ");

  assert.match(text("setup"), /`worktree\.setup`/);
  assert.match(text("orchestrate"), /`worktree\.setup`/);
  assert.match(text("orchestrate"), /`setup\.log`/, "it says where a failed setup is read");
  assert.doesNotMatch(text("orchestrate"), /install its dependencies|npm ci/i);
});

test("lth setup detect proposes the local environment from the package's scripts or a compose file, and never a remote one", (t) => {
  const env = isolatedEnv(tempDir(t));

  const propose = (files: Record<string, string>) => {
    const repo = makeRepo(tempDir(t), env);

    for (const [name, text] of Object.entries(files)) writeFileSync(join(repo, name), text);

    git(repo, env, "add", ".");

    return Object.fromEntries(
      detect(repo)
        .proposals.filter(({ key }) => key.startsWith("env."))
        .map(({ key, value }) => [key, value]),
    );
  };

  const pkg = (scripts: Record<string, string>) => ({ "package.json": JSON.stringify({ scripts }) });
  const app = propose(pkg({ start: "node dist", dev: "vite", "db:reset": "node seed.js" }));

  assert.equal(app["env.up"], "npm run dev");
  assert.equal(app["env.reset"], "npm run db:reset");
  assert.equal(app["env.url"], null, "the user says it");

  const composed = propose({ "compose.yaml": "services: {}\n" });

  assert.equal(composed["env.up"], "docker compose up");
  assert.equal(composed["env.down"], "docker compose down");

  assert.equal(propose(pkg({ dev: "ssh build npm start" }))["env.up"], null);
});

test("the setup skill asks for the local environment's settings", () => {
  const text = readFileSync(join(skills, "setup", "SKILL.md"), "utf8");

  for (const key of ["url", "up", "status", "down", "reset", "test_data", "timeout"]) assert.ok(text.includes(`\`env.${key}\``), key);
});

test("the setup skill shows the instructions' exact texts before the approved hash writes them, and offers them in a repo already set up", () => {
  const text = readFileSync(join(skills, "setup", "SKILL.md"), "utf8").replace(/\s+/g, " ");
  const part = text.slice(text.indexOf("## 5."), text.indexOf("## Rules"));

  assert.ok(part.indexOf("exact text of each") > 0 && part.indexOf("exact text of each") < part.indexOf("`--approve <hash>`"));
  assert.match(text, /the repo is set up already: section 5 alone/);
});
