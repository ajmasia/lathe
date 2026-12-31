import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { updateRepoConfig } from "../src/config.ts";
import { sensitiveOf } from "../src/risk.ts";
import { setting } from "../src/shared.ts";
import { REPO_ID } from "./harness.ts";
import { tempDir } from "./helpers.ts";
import { namesOf, project, state } from "./harness-upgrade.ts";

test("settings already beside the wiki go with it into the repo", (t) => {
  const c = project(t);

  c.yes({ place: "keep" });
  assert.match(c.inBranch(c.yes({ place: "repo" }).data.branch, "lathe.yaml"), /language: es/);
});

test("--leave and test data count for settings already beside the wiki too, and what the new file lacks stays the user's", (t) => {
  const c = project(t);

  c.yes({ place: "keep", share: ["env.test_data"] });
  assert.match(c.run({ place: "keep", leave: ["language"] }).error!, /shares language already/);
  assert.equal(c.own("env.test_data"), undefined);

  const { branch } = c.yes({ place: "repo", leave: ["language"] }).data;

  assert.doesNotMatch(c.inBranch(branch, "lathe.yaml"), /in the safe|language/);
  assert.match(c.inBranch(branch, "lathe.yaml"), /npm run lint/);
  c.merge(branch);
  assert.deepEqual(c.yes().data.becomeYours.sort(), ["env.test_data", "language"]);
  assert.equal(setting(c.repo, "language"), "es");
  assert.equal(setting(c.repo, "env.test_data"), "ana, in the safe");
});

test("with nothing shared the place chosen is remembered, and the folder in use is never one to remove", (t) => {
  const c = project(t);
  const to = join(tempDir(t), "bookshop");
  const leave = [...namesOf(c.run().data.settings), "env.test_data"];

  assert.equal(c.yes({ place: to, leave }).code, 0);
  assert.equal(existsSync(join(to, "lathe.yaml")), false);
  assert.equal(c.run().data.upToDate, true);
  assert.equal(c.run().data.mayRemove, c.old);

  c.mine("vault.place", c.old);
  assert.equal(c.yes({ place: "keep", leave }).code, 0);
  assert.equal(c.run().data.upToDate, true);
  assert.equal(c.run().data.mayRemove, undefined);
});

test("a setting left out is remembered with a lathe.yaml there before, outside the repo and in it, until it is asked for", (t) => {
  const c = project(t);

  c.put("lathe.yaml", `repo: ${REPO_ID}\nlanguage: es\n`);
  updateRepoConfig(REPO_ID, (doc) => void doc.deleteIn(["language"]));

  const leave = namesOf(c.run().data.settings).filter((k) => k !== "language");

  assert.ok(leave.includes("commands.lint"));
  assert.equal(c.run({ place: "keep", leave }).data.upToDate, true);
  assert.equal(c.run().data.upToDate, true);

  c.merge(c.yes({ place: "repo", leave }).data.branch);
  c.yes();
  assert.equal(c.run().data.upToDate, true);

  const { branch } = c.yes({ share: ["commands.lint"] }).data;

  assert.match(c.inBranch(branch, "lathe.yaml"), /language: es\n(.*\n)*.*lint: npm run lint/);
});

test("one the old file shared is left out for good too, in a new folder and when the repo's branch is started again", (t) => {
  const c = project(t);

  c.yes({ place: "keep" });

  const { branch } = c.yes({ place: "repo", leave: ["language"] }).data;

  c.g("branch", "-q", "-D", branch);
  assert.doesNotMatch(c.inBranch(c.yes({ place: "repo" }).data.branch, "lathe.yaml"), /language/);

  const f = project(t);
  const to = join(tempDir(t), "bookshop");

  f.yes({ place: "keep" });
  f.yes({ place: to, leave: ["language"] });
  assert.equal(f.own("language"), "es");
  assert.equal(f.run().data.upToDate, true);
});

test("a setting that cannot be beside the team's is said, never written over it", (t) => {
  const c = project(t);

  c.put("lathe.yaml", `repo: ${REPO_ID}\nforge: github\n`);
  updateRepoConfig(REPO_ID, (doc) => void doc.deleteIn(["forge"]));
  c.mine("forge.required_checks", "build");

  const { branch } = c.yes({ place: "repo" }).data;

  assert.match(c.inBranch(branch, "lathe.yaml"), /forge: github/);
  c.merge(branch);
  c.yes();
  assert.match(c.run({ share: ["forge.required_checks"] }).error!, /holds only one of the two/);
  // One that every clone would refuse.
  c.mine("git.branch", "{type} {slug}");
  assert.match(c.run({ share: ["git.branch"] }).error!, /would refuse it/);
});

test("a setting that cannot become the user's beside another of theirs stops the move before anything is written", (t) => {
  for (const [shared, mine, value] of [
    ["forge: github", "forge.required_checks", "build"],
    ["forge:\n  required_checks: build", "forge", "github"],
  ] as const) {
    const c = project(t);
    const to = join(tempDir(t), "bookshop");

    c.put("lathe.yaml", `repo: ${REPO_ID}\n${shared}\n`);
    updateRepoConfig(REPO_ID, (doc) => void doc.deleteIn(["forge"]));
    c.mine(mine, value);

    const before = state(c);

    for (const place of [to, "repo"]) {
      const stopped = c.run({ place, leave: ["forge", "forge.required_checks"] });

      assert.match(stopped.error!, /would lose forge/);
      assert.equal(stopped.data.hash, undefined);
    }

    assert.equal(state(c), before);
    assert.equal(existsSync(to), false);
  }
});

test("one shared in the old place after the copy never writes over the user's at the change-over, and is named", (t) => {
  const c = project(t);

  updateRepoConfig(REPO_ID, (doc) => void doc.deleteIn(["forge"]));
  c.mine("forge.required_checks", "build");
  c.put("lathe.yaml", `repo: ${REPO_ID}\nlanguage: es\n`);
  c.merge(c.yes({ place: "repo", leave: ["forge.required_checks"] }).data.branch);
  c.put("lathe.yaml", `repo: ${REPO_ID}\nlanguage: es\nforge: github\n`);
  assert.deepEqual(c.yes().data.notKept, ["forge"]);
  assert.equal(c.own("forge.required_checks"), "build");
});

test("a setting asked for by name and not shared is said, with why", (t) => {
  const c = project(t);

  c.put("lathe.yaml", `repo: ${REPO_ID}\nforge: github\n`);
  updateRepoConfig(REPO_ID, (doc) => void doc.deleteIn(["forge"]));
  c.mine("forge.required_checks", "build");
  assert.match(c.run({ place: "keep", share: ["forge.required_checks"] }).error!, /holds only one of the two/);
  assert.match(c.run({ place: "keep", share: ["ui.paths"] }).error!, /no value of it/);

  c.merge(c.yes({ place: "repo", leave: ["language"] }).data.branch);
  assert.match(c.run({ share: ["language"] }).hint!, /change over first/);
  c.yes();
  assert.match(c.run({ share: ["ui.paths"] }).error!, /no value of it/);

  const stock = readFileSync(join(c.old, "wiki/stock.md"), "utf8");

  c.put("wiki/stock.md", "# Later\n");
  assert.match(c.run({ share: ["language"] }).error!, /pages to bring first/);
  c.put("wiki/stock.md", stock);
  assert.equal(c.run({ share: ["language"] }).data.branch, "chore/project-wiki-2");
});

test("going back to keep the wiki outside is remembered, also with its lathe.yaml there", (t) => {
  const c = project(t);

  c.yes({ place: "keep" });
  c.yes({ place: "repo" });
  assert.equal(c.run({ place: "keep" }).data.upToDate, true);
  assert.equal(c.run().data.upToDate, true);
});

test("the sensitive paths only the old file had stay sensitive when they are left out", (t) => {
  const c = project(t);

  c.put("lathe.yaml", `repo: ${REPO_ID}\nrisk:\n  tier2: src/auth/**, src/{a,b}/**\n`);
  c.mine("risk.tier2", "src/pay/**");
  c.yes({ place: join(tempDir(t), "bookshop"), leave: ["risk.tier2"] });
  assert.deepEqual(sensitiveOf(c.repo).sort(), ["src/auth/**", "src/pay/**", "src/{a,b}/**"]);
});

test("a setting to share waits, and says so, while a branch of lathe's does", (t) => {
  const c = project(t);

  c.merge(c.yes({ place: "repo", leave: ["language", "commands.lint"] }).data.branch);
  c.yes();
  rmSync(c.old, { recursive: true });

  const { branch } = c.yes({ share: ["language"] }).data;

  assert.deepEqual(c.run({ share: ["commands.lint"] }).data.waits, [branch]);
  assert.equal(c.run({ share: ["commands.lint"] }).code, 3);
  assert.deepEqual(c.run().data.waits, [branch]);
});

test("a setting left out is shared once the user asks for it", (t) => {
  const c = project(t);

  c.yes({ place: "keep", leave: ["language"] });
  assert.equal(c.run().data.upToDate, true);
  c.yes({ place: "keep", share: ["env.test_data", "language"] });
  assert.match(readFileSync(join(c.old, "lathe.yaml"), "utf8"), /in the safe/);
  assert.match(readFileSync(join(c.old, "lathe.yaml"), "utf8"), /language: es/);
});

test("the user's settings the file beside the wiki lacks are offered, and one changed there after the copy is not lost", (t) => {
  const c = project(t);

  c.put("lathe.yaml", `repo: ${REPO_ID}\nlanguage: es\n`);
  assert.ok(namesOf(c.run().data.settings).includes("commands.lint"));

  const { branch } = c.yes({ place: "repo", leave: ["commands.lint"] }).data;

  updateRepoConfig(REPO_ID, (doc) => void doc.deleteIn(["language"]));
  c.put("lathe.yaml", `repo: ${REPO_ID}\nlanguage: fr\n`);
  c.merge(branch);
  assert.deepEqual(c.yes().data.becomeYours, ["language"]);
  assert.equal(setting(c.repo, "language"), "fr");
  assert.ok(c.run().data.yoursOnly.includes("commands.lint"));
});

test("a base that says where the shared file is read from stays the user's", (t) => {
  const c = project(t);

  c.g("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  c.g("update-ref", "refs/remotes/origin/develop", "refs/remotes/origin/main");
  c.mine("git.base", "develop");
  c.yes({ place: "keep" });
  assert.equal(c.own("git.base"), "develop");
});
