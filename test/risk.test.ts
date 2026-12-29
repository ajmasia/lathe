import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, matchesGlob } from "node:path";
import { claude } from "../src/agent/claude.ts";
import { shapeProblems } from "../src/deliver-pr.ts";
import { changedFiles, riskOf, riskText, splitGlobs, withRisk } from "../src/risk.ts";
import { git, isolatedEnv, makeRepo, tempDir } from "./helpers.ts";

type T = Parameters<typeof tempDir>[0];

/** A repo on main, then a branch that adds `files`. */
function branch(t: T, files: string[]) {
  const home = tempDir(t);
  const env = {
    ...isolatedEnv(home),
    GIT_AUTHOR_NAME: "T",
    GIT_AUTHOR_EMAIL: "t@example.invalid",
    GIT_COMMITTER_NAME: "T",
    GIT_COMMITTER_EMAIL: "t@example.invalid",
  };
  const repo = makeRepo(tempDir(t), env, "git@github.com:owner/repo.git");

  git(repo, env, "switch", "-q", "-c", "feat/x");

  for (const f of files) {
    mkdirSync(join(repo, f, ".."), { recursive: true });
    writeFileSync(join(repo, f), "x\n");
  }

  git(repo, env, "add", ".");
  git(repo, env, "commit", "-q", "-m", "feat: x");

  return { env, repo };
}

test("the tier comes from the files: documentation only is 0, code is 1, the repo's sensitive paths are 2", (t) => {
  const docs = branch(t, ["README.md", "docs/decisions/0016.md"]);

  assert.equal(riskOf(changedFiles(docs.repo, "main"), []).tier, 0);

  const code = branch(t, ["src/agent/claude.ts", "src/risk.ts", "test/risk.test.ts", "README.md"]);
  const risk = riskOf(changedFiles(code.repo, "main"), []);

  assert.equal(risk.tier, 1);
  assert.deepEqual(risk.areas, [
    { area: "(root)", files: ["README.md"] },
    { area: "src/agent", files: ["src/agent/claude.ts"] },
    { area: "src", files: ["src/risk.ts"] },
    { area: "test", files: ["test/risk.test.ts"] },
  ]);

  const sensitive = riskOf(changedFiles(code.repo, "main"), ["src/agent/**", "src/guard.ts"]);

  assert.equal(sensitive.tier, 2);
  assert.match(sensitive.why, /src\/agent\/claude\.ts/);
});

test("agent instructions and CI configuration are never documentation, in any repo (S1-1)", () => {
  // Agent-neutral: AGENTS.md anywhere, and CI's configuration.
  for (const file of ["AGENTS.md", "pkg/AGENTS.md", ".github/ISSUE_TEMPLATE/bug.md", ".github/workflows/ci.yml"]) {
    assert.equal(riskOf([file], [], []).tier, 1, file);
  }

  // The agent's own instruction files come from its adapter (ADR 0009).
  for (const file of ["CLAUDE.md", "docs/CLAUDE.md", ".claude/commands/build.md", ".claude/settings.json"]) {
    assert.ok(
      claude.instructionFiles.some((g) => matchesGlob(file.replace(/(^|\/)\.+/g, "$1"), g) || matchesGlob(file, g)),
      file,
    );
    assert.equal(riskOf([file], []).tier, 1, file);
  }

  assert.equal(riskOf(["notes/RULES.md"], [], ["**/RULES.md"]).tier, 1, "whatever the adapter names");

  // Whatever their case, as a case-insensitive filesystem reads them, and AGENTS.override.md too (S16-1).
  for (const file of ["claude.md", "pkg/Agents.md", "AGENTS.override.md", ".Claude/commands/x.md"]) {
    assert.equal(riskOf([file], []).tier, 1, file);
  }

  assert.equal(riskOf(["README.md", "docs/guide.md"], []).tier, 0, "documentation is still tier 0");
});

test("the files of a change list a submodule bump, whatever diff.ignoreSubmodules says (C15-1)", (t) => {
  const { repo, env } = branch(t, ["docs/a.md"]);
  const sha = git(repo, env, "rev-parse", "HEAD");

  git(repo, env, "update-index", "--add", "--cacheinfo", `160000,${sha},vendor/dep`);
  git(repo, env, "commit", "-q", "-m", "chore: bump dep");
  git(repo, env, "config", "diff.ignoreSubmodules", "all");
  assert.ok(changedFiles(repo, "main").includes("vendor/dep"));
});

test("only Markdown and docs/ are documentation: an .mdx file, which runs when built, is at least tier 1 (S18-1)", () => {
  assert.equal(riskOf(["README.md", "docs/guide.md", "docs/diagram.svg"], [], []).tier, 0);

  for (const file of ["guide.mdx", "docs/guide.mdx", "docs/Guide.MDX", "notes.rst"]) assert.equal(riskOf([file], [], []).tier, 1, file);
});

test("a sensitive glob reaches hidden files and folders: ** takes .github/workflows to tier 2 (S1-2)", () => {
  assert.equal(riskOf([".github/workflows/release.yml"], ["**"]).tier, 2);
  assert.equal(riskOf(["src/.hidden.ts"], ["src/**"]).tier, 2);
  assert.equal(riskOf([".github/workflows/release.yml"], [".github/**"]).tier, 2);
  assert.equal(riskOf([".github/workflows/release.yml"], ["src/**"]).tier, 1);
});

test("a file's area never repeats it: the root's files share one line, a file in a folder goes under the folder", () => {
  const { areas } = riskOf(["AGENTS.md", "README.md", "src/cli.ts", "src/risk.ts", "src/agent/claude.ts", "docs/decisions/0016.md"], []);

  assert.deepEqual(areas, [
    { area: "(root)", files: ["AGENTS.md", "README.md"] },
    { area: "src", files: ["src/cli.ts", "src/risk.ts"] },
    { area: "src/agent", files: ["src/agent/claude.ts"] },
    { area: "docs/decisions", files: ["docs/decisions/0016.md"] },
  ]);
  assert.match(riskText({ tier: 1, why: "code changes", areas }), /^- `\(root\)`: `AGENTS.md`, `README.md`$/m);
});

test("lth's part goes under the author's Risk section, or as a new section at the end", () => {
  const part = riskText({ tier: 1, why: "code changes", areas: [{ area: "src", files: ["src/risk.ts"] }] });

  assert.equal(part, "**Tier 1**: code changes.\n\n- `src`: `src/risk.ts`");

  const theirs = "## Problem\nx\n\n## Risk\nLow: one function.\n\n## Notes\nmore\n";

  assert.equal(withRisk(theirs, part), `## Problem\nx\n\n## Risk\nLow: one function.\n\n${part}\n\n## Notes\nmore\n`);
  assert.equal(withRisk("## Problem\nx\n", part), `## Problem\nx\n\n## Risk\n\n${part}\n`);
  assert.equal(withRisk("## Problem\nx\n\n## Risk\n", part), `## Problem\nx\n\n## Risk\n\n${part}\n`);
});

test("a Risk part lth wrote before is replaced, the author's own text and samples in fences kept, CRLF or not", () => {
  const old = riskText(riskOf(["src/a.ts", "b.ts"], ["b.ts"]));
  const now = riskText(riskOf(["src/a.ts", "docs/c.md"], []));
  const none = "## Problem\nx\n";
  const own = "## Problem\nx\n\n## Risk\nLow: one function.\n\n- `a`: mine\n\n## Notes\nmore\n";
  const fenced = `## Risk\n\n\`\`\`\n${old}\n\`\`\`\n`;

  for (const body of [none, own, fenced]) {
    assert.equal(withRisk(withRisk(body, old), now), withRisk(body, now));
    assert.equal(withRisk(withRisk(body, old).replaceAll("\n", "\r\n"), now), withRisk(body, now));
  }

  assert.ok(withRisk(fenced, now).includes(old), "a sample is the author's");
  assert.ok(withRisk(withRisk(own, old), now).includes("- `a`: mine"));
  assert.equal(withRisk("", now), `## Risk\n\n${now}\n`);
});

test("headings inside fenced code are not sections, and a large change is summed up", () => {
  const part = "**Tier 1**: code changes.";
  const sample = "## Testing\n\n```md\n## Risk\nnot this\n```\n";
  const shell = "## Risk\nRun:\n\n```sh\n# reset the cache\nnpm test\n```\n";

  assert.equal(withRisk(sample, part), `${sample}\n## Risk\n\n${part}\n`);
  assert.equal(withRisk(shell, part), `${shell}\n${part}\n`);

  const files = Array.from({ length: 2000 }, (_, i) => `src/m${i % 60}/f${i}.ts`);
  const text = riskText(riskOf(files, []));

  assert.ok(text.length < 20_000, `${text.length} characters: a forge takes about 65 000 in all`);
  assert.match(text, /and 23 more files/);
  assert.match(text, /- 20 more areas, 660 files/);
});

test("a brace list in the sensitive paths stays whole, and moving a file out of one counts", (t) => {
  assert.deepEqual(splitGlobs("src/{guard,agent}.ts, docs/**\nsecrets/*"), ["src/{guard,agent}.ts", " docs/**", "secrets/*"]);

  const { env, repo } = branch(t, ["src/auth/session.ts"]);

  git(repo, env, "switch", "-q", "-c", "feat/move");
  git(repo, env, "mv", "src/auth/session.ts", "src/session.ts");
  git(repo, env, "commit", "-q", "-m", "refactor: move session");

  const files = changedFiles(repo, "feat/x");

  assert.deepEqual(files.sort(), ["src/auth/session.ts", "src/session.ts"]);
  assert.equal(riskOf(files, ["src/auth/**"]).tier, 2);
});

test("odd file names come as they are, long paths stay under the cap, and a base with no common commit is said", (t) => {
  const { env, repo } = branch(t, ['src/auth/a"b.ts']);

  assert.deepEqual(changedFiles(repo, "main"), ['src/auth/a"b.ts']);
  assert.equal(riskOf(changedFiles(repo, "main"), ["src/auth/**"]).tier, 2);

  const long = Array.from({ length: 400 }, (_, i) => `src/m${i % 40}/${"x".repeat(150)}${i}.ts`);

  assert.ok(riskText(riskOf(long, [])).length < 21_000);

  git(repo, env, "checkout", "-q", "--orphan", "alone");
  git(repo, env, "commit", "-q", "--allow-empty", "-m", "chore: alone");

  assert.throws(() => changedFiles(repo, "main"), /share no commit here/);
});

test("the author no longer has to write the Risk section", () => {
  const body = "## Problem\nCloses #6\n\n## Solution\ns\n\n## Testing\nt\n\n## How to revert\nr\n";

  assert.deepEqual(shapeProblems("feat(x): y", body, "Closes #6"), []);
});

test("the Risk part is never inside an HTML comment, whatever comments the description holds (#248)", () => {
  const part = "**Tier 1**: code changes.";
  const end = `\n\n## Risk\n\n${part}\n`;

  for (const hidden of [
    "## What\nx\n\n<!--\n## Risk\nSay what could break.\n-->",
    "- <!-- a\n  b -->\n- c",
    "<details>\n<!-- a\nb -->\n</details>",
    // A stray backtick opens no code span that reaches into a comment.
    "## What\nA ` tick\n<!--\n`x`\n## Risk\n-->",
    "A ` tick\n```sh\necho `date\n```\n\n<!--\n## Risk\n## Notes\n-->",
    // A fence opened in a comment is no fence.
    "<!--\n```\n-->\n\n## What\nx",
  ])
    assert.equal(withRisk(hidden, part), hidden + end, hidden);

  // The author's own section holds a comment with a heading in it: the part goes past the comment.
  assert.equal(
    withRisk("## Risk\n<!--\n## Notes\n-->\n\n## Testing\nx\n", part),
    `## Risk\n<!--\n## Notes\n-->\n\n${part}\n\n## Testing\nx\n`,
  );

  // A comment never closed hides all that follows: the part goes before it.
  assert.equal(withRisk("## What\nx\n<!-- open\n\n## Risk\n", part), `## What\nx${end}\n<!-- open\n\n## Risk\n`);
  assert.equal(withRisk("## Risk\nLow.\n\n<!-- open\n", part), `## Risk\nLow.\n\n${part}\n\n<!-- open\n`);
  assert.equal(withRisk("## What\n<!-- a\n--> <!-- open\n", part), `## What${end}\n<!-- a\n--> <!-- open\n`);

  // Nor does a --> past the end of the comment's HTML block close it: the forge shows that one as text.
  for (const open of [
    "<!-- a --> <!-- b\n\n## Risk\n-->",
    "- <!-- a\nb -->",
    "> <!-- a\n\nb -->",
    "- a\n\n  <!-- a\nb -->",
    "<details><!-- a\n\nb -->\n</details>",
    "<details>\n<!-- a\n\nb -->\n</details>",
    "<details>\nThe `<!--` mark\n</details>",
    "- <details>\n  <!-- a\nb -->",
    "<pre>\n\n`<!--` mark\n</pre>",
    // A fence in a list ends with its item.
    "- ```\n  x\n\n<!-- open",
  ]) {
    const got = withRisk(`## What\nx\n\n${open}\n`, part);
    // An HTML block stays whole: the part goes before it.
    const hides = open.split("\n").findIndex((l) => /<details>|<pre>|<!--(?!.*-->)/.test(l));
    const before = ["## What", "x", "", ...open.split("\n").slice(0, hides)].join("\n").trimEnd();

    assert.ok(got.startsWith(before + end), got);
  }

  for (const body of ["x\n<!-- open\n", "## Risk\nLow.\n<!-- open\n", "<!--\n## Risk\n-->\n", "Risk\n---\nLow.\n\nNotes\n---\nx\n"])
    assert.equal(withRisk(withRisk(body, "**Tier 0**: documentation only."), part), withRisk(body, part), body);
});

test("a Risk section with an underlined heading is the author's, and an underlined heading ends one (#248)", () => {
  const part = "**Tier 1**: code changes.";

  assert.equal(withRisk("Risk\n----\nLow.\n\nNotes\n=====\nx\n", part), `Risk\n----\nLow.\n\n${part}\n\nNotes\n=====\nx\n`);
});

test("a link or a tag alone on its line, over a fenced block, does not hide a comment below it (#248)", () => {
  const part = "**Tier 1**: code changes.";
  const rest = "```\na\n\nb\n```\n\n<!--\n## Risk\n## Notes\n-->";

  for (const line of ["<https://ci.example.com/run/1>", "<me@example.com>", 'It ran.\n<img src="x.png">']) {
    const got = withRisk(`${line}\n${rest}`, part);

    // Never between the comment's opening and its end.
    assert.ok(!got.slice(got.indexOf("<!--"), got.indexOf("-->")).includes(part), got);
    assert.equal(got.split(part).length, 2);
  }

  // A link is a paragraph for sure: the part goes at the end, as after any other.
  assert.equal(
    withRisk(`<https://ci.example.com/run/1>\n${rest}`, part),
    `<https://ci.example.com/run/1>\n${rest}\n\n## Risk\n\n${part}\n`,
  );
});
