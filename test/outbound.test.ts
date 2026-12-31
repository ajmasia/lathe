import { test } from "node:test";
import assert from "node:assert/strict";
import { allowScanTime, commandWords, diffChunks, gitActions, scanBudget } from "../src/outbound.ts";

test("git commit and push are recognised by their words", () => {
  assert.deepEqual(
    gitActions("git add . && git commit -F msg.txt").map((a) => a.action),
    ["commit"],
  );
  assert.deepEqual(
    gitActions("git -C sub push origin main").map((a) => a.action),
    ["push"],
  );
  assert.deepEqual(
    gitActions("/usr/bin/git commit -m x; git push").map((a) => a.action),
    ["commit", "push"],
  );
  assert.deepEqual(gitActions("echo git commit is fine | cat"), []);
  assert.deepEqual(gitActions("git log --grep push"), []);
});

test("a diff's added lines become chunks at their line in the new file", () => {
  const diff = [
    "diff --git a/src/a.ts b/src/a.ts",
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    "@@ -3,0 +4,2 @@",
    "+one",
    "+two",
    "@@ -10 +12 @@",
    "-old",
    "+new",
  ].join("\n");

  assert.deepEqual(diffChunks(diff), [
    { where: "src/a.ts", line: 4, text: "one\ntwo" },
    { where: "src/a.ts", line: 12, text: "new" },
  ]);
});

test("command words keep quoted text whole and mark the separators", () => {
  assert.deepEqual(commandWords(`git commit -m "fix: a; b" && echo 'x y'|cat`), [
    "git",
    "commit",
    "-m",
    "fix: a; b",
    "&&",
    "echo",
    "x y",
    "|",
    "cat",
  ]);
});

test("a comment is no word of a command, up to the end of its line; a # inside a word or quotes is one", () => {
  const words = commandWords("# don't \\\ngit log a#b '#c' ;# it's\ncat <<EOF # d'oh\n# body\nEOF\n");

  assert.deepEqual(words, ["\n", "git", "log", "a#b", "#c", ";", "\n", "cat", "<<", "\0# body\n", "\n"]);
});

test("redirections are no words of a command, their & separates nothing, and a backslash joins two lines", () => {
  const words = commandWords("git push 2>&1 &>\"a log\" >> b \\\n  origin 'x > y' <in & ls>out");

  assert.deepEqual(words, ["git", "push", "origin", "x > y", "&", "ls"]);
});

test("an add or a push whose output is redirected is read as without it", () => {
  for (const to of ["&>/dev/null", " &>/dev/null", " &> log", " >log 2>&1", ">&2"]) {
    const [commit, push] = gitActions(`git add -A${to} && git commit -m x && git push${to}`);

    assert.deepEqual(commit?.added, { paths: [], untracked: true }, to);
    assert.deepEqual([push?.action, push?.words], ["push", []], to);
  }
});

test("a path from the home folder is followed there, also after another cd", (t) => {
  const home = process.env.HOME;

  t.after(() => {
    if (home === undefined) delete process.env.HOME;
    else process.env.HOME = home;
  });
  process.env.HOME = "/h";

  for (const command of ["cd ~/r && git push", "cd /tmp && cd ~/r && git push", "cd /tmp && git -C ~/r push"]) {
    assert.equal(gitActions(command)[0]?.dir, "/h/r", command);
  }
});

test("git behind a wrapper word, in a group or a condition, is recognised", () => {
  for (const command of [
    "timeout 60 git push",
    "env A=1 git push",
    "sudo git push",
    "rtk git push",
    "rtk bypass git push",
    "{ git push; }",
    "if git commit -m x; then :; fi",
    "nice -n 5 git push",
    "command git push",
  ]) {
    assert.equal(gitActions(command).length, 1, command);
  }
});

test("git -C names the folder the action is checked in, quoted paths with spaces included", () => {
  assert.deepEqual(
    gitActions('git -C "/a b" commit -m x').map((a) => [a.action, a.dir]),
    [["commit", "/a b"]],
  );
  assert.equal(gitActions("git push").at(0)?.dir, undefined);
});

test("an added line that starts with ++ is content, not a file header", () => {
  const diff = ["--- a/a.txt", "+++ b/a.txt", "@@ -0,0 +1,2 @@", "+++ secret", "+ok"].join("\n");

  assert.deepEqual(diffChunks(diff), [{ where: "a.txt", line: 1, text: "++ secret\nok" }]);
});

test("an escaped quote inside double quotes stays in the word", () => {
  const calls = gitActions('git commit -m "say \\"hi\\" now" && git push');

  assert.deepEqual(
    calls.map((c) => c.action),
    ["commit", "push"],
  );
  assert.equal(calls[0]!.words[1], 'say "hi" now');
});

test("a subshell and a cd before git are followed", () => {
  assert.deepEqual(
    gitActions("(git push)").map((c) => c.action),
    ["push"],
  );
  assert.equal(gitActions("cd ../b && git commit -m x").at(0)?.dir, "../b");
  assert.equal(gitActions("cd ../b && git -C sub push").at(0)?.dir, "../b/sub");
});

test("a git add notes what it stages: the paths it names, and whether untracked files come too", () => {
  const added = (command: string) => gitActions(command).at(0)?.added;

  assert.deepEqual(added("git add a.ts b.ts && git commit -m x"), { paths: ["a.ts", "b.ts"], untracked: true });
  assert.deepEqual(added("git add -A && git commit -m x"), { paths: [], untracked: true });
  assert.deepEqual(added("git add -A src && git commit -m x"), { paths: ["src"], untracked: true });
  assert.deepEqual(added("git add -u && git commit -m x"), { paths: [], untracked: false });
  assert.deepEqual(added("git add -u src && git commit -m x"), { paths: ["src"], untracked: false });
  assert.equal(added("git commit -m x"), undefined);
});

test("a cd inside a subshell ends with it", () => {
  assert.deepEqual(
    gitActions("(cd sub && git commit -m x) && git push").map((c) => [c.action, c.dir]),
    [
      ["commit", "sub"],
      ["push", undefined],
    ],
  );
});

test("a heredoc body is one word, not commands, and -F - reads it as the message", () => {
  assert.deepEqual(gitActions("cat > notes.md <<'EOF'\ngit push origin main\nEOF"), []);

  const [call] = gitActions("git commit -F - <<'EOF'\nfix: a\n\nbody\nEOF\n");

  assert.equal(call?.action, "commit");
  assert.equal(call?.message, "fix: a\n\nbody\n");
});

test("tests may give the scan more time, never less than a real push's 6 s, and give it back", () => {
  allowScanTime(1);
  assert.equal(scanBudget(), 6000);

  allowScanTime(60_000);
  assert.equal(scanBudget(), 60_000);

  allowScanTime(0);
  assert.equal(scanBudget(), 6000);
});
