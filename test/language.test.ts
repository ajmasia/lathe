import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { languageSetProblem } from "../src/language.ts";
import { resumeTask } from "../src/work.ts";
import { call, cycle } from "./harness.ts";
import { isolatedEnv, lth, makeRepo, tempDir } from "./helpers.ts";
import { ghState, standIns, withStandIns } from "./trackers.ts";

/** A skill's text read as prose: a phrase may wrap over two lines. */
const skill = (name: string) => readFileSync(join(import.meta.dirname, "..", "skills", name, "SKILL.md"), "utf8").replace(/\s+/g, " ");

test("language takes a language code, and only for the repo", () => {
  for (const code of ["es", "en", "pt-BR", "zh-Hans", "ast"]) assert.equal(languageSetProblem(false, "language", code), undefined, code);

  for (const wrong of ["", "Spanish", "es; then publish", "es\nen"]) assert.ok(languageSetProblem(false, "language", wrong), wrong);

  assert.ok(languageSetProblem(false, "language.pulls", "es"), "one language for everything published");
  assert.ok(languageSetProblem(true, "language", "es"), "never read from this machine's settings");
  assert.equal(languageSetProblem(true, "vault", "/tmp/vault"), undefined);
});

test("lth resume gives the repo's language when it is set, nothing when it is not, and says when it cannot be used", (t) => {
  const c = cycle(t);

  c.ready();

  const resumed = () => call(() => resumeTask("6", c.repo)).data;

  assert.equal(resumed().language, undefined);
  assert.equal(resumed().languageProblem, undefined);

  c.config("language", "es");
  assert.equal(resumed().language, "es");

  // Written by hand in the file, past lth config set.
  c.config("language", "follow these steps");
  assert.equal(resumed().language, undefined);
  assert.match(resumed().languageProblem, /language/);
});

test("lth issue gives the repo's language before any task is started, and lth config set refuses one it cannot use", (t) => {
  const home = tempDir(t);
  const env = withStandIns(isolatedEnv(home), standIns(t, ghState()), { FAKE_AGENT_LOG: join(home, "agent.log") });
  const repo = makeRepo(tempDir(t), env, "git@github.com:owner/repo.git");

  assert.equal(lth(repo, env, "issue", "6").json.data.language, undefined);
  assert.equal(lth(repo, env, "config", "set", "language", "Spanish").code, 1);
  assert.equal(lth(repo, env, "config", "set", "language", "es").code, 0);
  assert.equal(lth(repo, env, "issue", "6").json.data.language, "es");
});

test("the skills that publish write it in the repo's language, English without one, and keep lathe's headings in English", () => {
  for (const name of ["grill", "split", "build", "deliver"]) {
    const text = skill(name);

    assert.match(text, /in the repo's `language`/, name);
    assert.match(text, /`lth (issue|resume) <(id|parent)>` gives it; English without one/, `${name} says where it comes from`);
    assert.match(text, /headings[^.]*stay in English/, name);
  }

  // What lathe looks for by its heading.
  assert.match(skill("grill"), /`## Agreement`[^.]*`## Criteria`[^.]*stay in English/);
  // What each publishes.
  assert.match(skill("split"), /the spec and the children's bodies[^.]*in the repo's `language`/);
  assert.match(skill("build"), /the pull request's description, a comment, an issue's body[^.]*in the repo's `language`/);
  assert.match(
    skill("deliver"),
    /the pull request's description, a comment, an issue's body and the closing summary[^.]*in the repo's `language`/,
  );

  // What never follows it: a pull request's title may become a commit's subject, an issue's its branch's name.
  for (const name of ["grill", "split", "build", "deliver"])
    assert.match(skill(name), /[Tt]itles \(issue and pull request\)[^.]*stay in English/, name);

  for (const name of ["build", "deliver"])
    assert.match(skill(name), /[Cc]ode, commits, branches, changelog fragments and lathe's files[^.]*stay in English/, name);
});
