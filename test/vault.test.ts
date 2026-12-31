import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setValue, updateUserConfig } from "../src/config.ts";
import type { TaskState } from "../src/task.ts";
import { fileName, notePath, vaultSetProblem, vaultSettingProblem } from "../src/vault.ts";
import { resumeTask } from "../src/work.ts";
import { call, cycle } from "./harness.ts";
import { isolatedEnv, lth, makeRepo, tempDir } from "./helpers.ts";
import { ghState, standIns, withStandIns } from "./trackers.ts";

type T = Parameters<typeof tempDir>[0];

/** Task 6 in review with its pull request merged, and a scratch vault when asked. */
function merged(t: T, vault: boolean) {
  const c = cycle(t);
  const root = tempDir(t);

  if (vault) {
    updateUserConfig((doc) => setValue(doc, "vault", root));
    c.config("vault.project", "lathe");
  }

  c.ready();

  const { hash } = c.pr().data;

  assert.equal(c.pr({ approve: hash }).code, 0);
  c.mem.pulls[0]!.state = "merged";

  /** Every file under the vault's folder. */
  const files = () => readdirSync(root, { recursive: true, withFileTypes: true }).filter((e) => e.isFile());

  return { ...c, root, files };
}

test("closing a task writes one note to the vault with its sections, and says where; a second close does not write it again", (t) => {
  const c = merged(t, true);
  const first = c.close();

  assert.equal(first.code, 0);

  const note = first.data.note.note;

  assert.equal(note, join(c.root, "lathe", "raw", "Features", "6 - GitHub on the contract.md"));
  assert.equal(first.data.note.written, true);

  const text = readFileSync(note, "utf8");

  for (const heading of ["# 6 ", "## Intent", "## Criteria", "## Evidence", "## Judge", "## Review", "## Decisions", "## Links"])
    assert.ok(text.includes(heading), heading);

  assert.match(text, /Pull request: https:\/\/github.com\/owner\/repo\/pull\/100/);
  assert.match(text, /- code: 1 rounds/);
  assert.match(c.events(), /"event":"note-written"/);

  const again = c.close();

  assert.equal(again.data.note.written, false);
  assert.equal(c.files().length, 1);
});

test("without a vault configured, closing writes no note anywhere and says none", (t) => {
  const c = merged(t, false);
  const r = c.close();

  assert.equal(r.code, 0);
  assert.deepEqual(r.data.note, { note: "none" });
  assert.equal(c.files().length, 0);
});

test("a note with a secret in it is not written, and the close still goes through", (t) => {
  const c = merged(t, true);

  writeFileSync(join(c.dir(), "work.md"), `# 6\n\n## Evidence\n\ntoken ghp_${"a1B2c3D4e5".repeat(4).slice(0, 36)}\n`);

  const r = c.close();

  assert.equal(r.code, 0);
  assert.equal(r.data.note.note, "not written");
  assert.ok(r.data.note.findings.length > 0);
  assert.equal(c.files().length, 0);
});

test("lth resume names the project wiki's index when the vault has one, and nothing without it", (t) => {
  const c = merged(t, true);

  assert.equal(call(() => resumeTask("6", c.repo)).data.wiki, undefined);

  mkdirSync(join(c.root, "lathe", "wiki"), { recursive: true });
  writeFileSync(join(c.root, "lathe", "wiki", "index.md"), "# lathe wiki\n");

  assert.equal(call(() => resumeTask("6", c.repo)).data.wiki, join(c.root, "lathe", "wiki", "index.md"));
});

test("lth config --user keeps this machine's vault apart from any repo", (t) => {
  const c = cycle(t);
  const set = lth(c.repo, c.env, "config", "--user", "set", "vault", "/tmp/vault");

  assert.equal(set.code, 0);
  assert.ok(set.json.data.file.endsWith(join("lathe", "config.yaml")));
  assert.equal(lth(c.repo, c.env, "config", "--user", "get", "vault").json.data.value, "/tmp/vault");
  assert.equal(lth(c.repo, c.env, "config", "get", "vault").code, 3, "not in the repo's config");
  assert.ok(!existsSync(join(c.repo, "lth")));
});

test("a vault setting lathe cannot use is refused with its reason; one it can use is not", () => {
  for (const value of ["", "  ", "notes", "./notes", "~notes"]) assert.ok(vaultSettingProblem("vault", value), `vault ${value}`);

  for (const value of ["/abs/vault", "~", "~/Obsidian"]) assert.equal(vaultSettingProblem("vault", value), undefined, value);

  for (const value of ["", " ", ".", "..", "a/b", "a\\b", "../up"])
    assert.ok(vaultSettingProblem("vault.project", value), `project ${value}`);

  assert.equal(vaultSettingProblem("vault.project", "lathe"), undefined);
  assert.equal(vaultSettingProblem("tracker.kind", "anything"), undefined, "other keys are not the vault's");
});

test("a key below or above the vault or its project is refused, as it would turn the setting into a map or drop it; a value that is not text is named as such", () => {
  assert.ok(vaultSetProblem(true, "vault.x", "y"));
  assert.ok(vaultSetProblem(false, "vault.project.name", "foo"));
  assert.equal(vaultSetProblem(false, "vault.x", "y"), undefined, "the repo's vault.x is not read");
  assert.ok(vaultSetProblem(false, "vault", "foo"), "in the repo, vault holds the project: setting it would drop vault.project");
  assert.ok(vaultSetProblem(true, "vault.project", "lathe"), "on this machine it would turn vault into a map too");
  assert.ok(vaultSetProblem(true, "vault", "notes"));
  assert.equal(vaultSetProblem(false, "vault.project", "lathe"), undefined);
  assert.doesNotMatch(vaultSettingProblem("vault.project", { name: "foo" })!, /empty/);
  assert.doesNotMatch(vaultSettingProblem("vault", { x: "y" })!, /empty/);
});

test("lth config set refuses a vault or a vault project lathe cannot use, saying why, and keeps what was there", (t) => {
  const c = cycle(t);

  assert.equal(lth(c.repo, c.env, "config", "--user", "set", "vault", "/tmp/vault").code, 0);

  const vault = lth(c.repo, c.env, "config", "--user", "set", "vault", "notes");

  assert.equal(vault.code, 1);
  assert.match(vault.json.error ?? "", /vault "notes"/);
  assert.equal(lth(c.repo, c.env, "config", "--user", "get", "vault").json.data.value, "/tmp/vault");

  const project = lth(c.repo, c.env, "config", "set", "vault.project", "a/b");

  assert.equal(project.code, 1);
  assert.match(project.json.error ?? "", /vault.project "a\/b"/);
  assert.equal(lth(c.repo, c.env, "config", "get", "vault.project").code, 3, "not written");
});

test("a vault setting already in a file that lathe cannot use is named with its reason at close and in resume; nothing is written", (t) => {
  for (const [vault, project, named] of [
    ["notes", "lathe", /vault "notes"/],
    [null, "..", /vault.project "\.\."/],
    [null, "a/b", /vault.project "a\/b"/],
  ] as const) {
    const c = merged(t, true);

    if (vault) updateUserConfig((doc) => setValue(doc, "vault", vault));

    c.config("vault.project", project);

    const resumed = call(() => resumeTask("6", c.repo));

    assert.match(resumed.data.vault, named);
    assert.equal(resumed.data.wiki, undefined);

    const r = c.close();

    assert.equal(r.code, 0);
    assert.equal(r.data.note.note, "not written", `${vault} ${project}`);
    assert.match(r.data.note.findings.join(" "), named);
    assert.equal(c.files().length, 0);
    assert.ok(!existsSync(join(c.repo, "notes")));
  }
});

test("a missing vault setting is no vault, silently: no reason at close or in resume", (t) => {
  const c = merged(t, false);

  c.config("vault.project", "a/b");

  assert.equal(call(() => resumeTask("6", c.repo)).data.vault, undefined);
  assert.deepEqual(c.close().data.note, { note: "none" });
});

test("a note ai-rig already wrote for the task, in any category or in a task folder, is not written again", (t) => {
  for (const place of ["Research/6 - Its own title.md", "Features/6 - Big task/6 - notes.md"]) {
    const c = merged(t, true);
    const existing = join(c.root, "lathe", "raw", place);

    mkdirSync(join(existing, ".."), { recursive: true });
    writeFileSync(existing, "# 6\n");

    const r = c.close();

    assert.deepEqual(r.data.note, { note: existing, written: false });
    assert.equal(c.files().length, 1);
  }
});

test("a vault that cannot be written leaves the close done and says the note was not written; a rerun writes it", (t) => {
  const c = merged(t, true);

  mkdirSync(join(c.root, "lathe"), { recursive: true });
  writeFileSync(join(c.root, "lathe", "raw"), "not a folder");

  const r = c.close();

  assert.equal(r.code, 0);
  assert.equal(r.data.note.note, "not written");
  assert.match(r.data.note.findings[0], /vault could not be used/);
  assert.equal(c.state().state, "done");

  rmSync(join(c.root, "lathe", "raw"));
  assert.equal(c.close().data.note.written, true);
});

test("a task the close leaves short of done gets no note yet", (t) => {
  const c = merged(t, true);

  c.move("6", "building");

  const r = c.close();

  assert.equal(r.code, 0);
  assert.match(r.data.task, /left building/);
  assert.deepEqual(r.data.note, { note: "not written: the task is not done" });
  assert.equal(c.files().length, 0);
});

test("a fix goes under Bugs, and a title is named as ai-rig names it: safe characters, cut at 80, never empty", () => {
  const task = { issue: "7", title: "Fix #12 crash", branch: "fix/7-crash" } as TaskState;

  assert.equal(notePath("/v/p", task), join("/v/p", "raw", "Bugs", "7 - Fix 12 crash.md"));
  assert.equal(fileName("7", "a/b: [c]^ d?"), "7 - a b c d.md");
  assert.equal(fileName("7", "x".repeat(100)), `7 - ${"x".repeat(80)}.md`);
  assert.equal(fileName("7", "###"), "7 - untitled.md");
});

test("a vault folder that does not exist gets no note made up for it", (t) => {
  const c = merged(t, true);

  updateUserConfig((doc) => setValue(doc, "vault", join(c.root, "typo")));

  const r = c.close();

  assert.equal(r.code, 0);
  assert.equal(r.data.note.note, "not written");
  assert.match(r.data.note.findings[0], /does not exist/);
  assert.ok(!existsSync(join(c.root, "typo")));
});

test("lth issue names the project wiki's index before any task is started", (t) => {
  const home = tempDir(t);
  const vault = tempDir(t);
  const env = withStandIns(isolatedEnv(home), standIns(t, ghState()), { FAKE_AGENT_LOG: join(home, "agent.log") });
  const repo = makeRepo(tempDir(t), env, "git@github.com:owner/repo.git");

  mkdirSync(join(vault, "lathe", "wiki"), { recursive: true });
  writeFileSync(join(vault, "lathe", "wiki", "index.md"), "# lathe wiki\n");
  assert.equal(lth(repo, env, "issue", "6").json.data.wiki, undefined, "no vault set");
  lth(repo, env, "config", "--user", "set", "vault", vault);
  lth(repo, env, "config", "set", "vault.project", "lathe");

  const r = lth(repo, env, "issue", "6");

  assert.equal(r.code, 0);
  assert.equal(r.json.data.wiki, join(vault, "lathe", "wiki", "index.md"));
});

test("a vault written with ~ is the user's home, as ai-rig takes it", (t) => {
  const c = merged(t, true);
  const vault = join(c.home, "vault");

  mkdirSync(vault);
  updateUserConfig((doc) => setValue(doc, "vault", "~/vault"));

  assert.equal(c.close().data.note.note, join(vault, "lathe", "raw", "Features", "6 - GitHub on the contract.md"));
});

test("a task folder ai-rig keeps for the task, with no note yet, gets the note inside it", (t) => {
  const c = merged(t, true);
  const folder = join(c.root, "lathe", "raw", "Features", "6 - Big task");

  mkdirSync(folder, { recursive: true });

  assert.equal(c.close().data.note.note, join(folder, "6 - notes.md"));
});

test("a retro given at close is shown in the closing preview, bound to its hash, and added to the note as its Retro", (t) => {
  const c = merged(t, true);
  const summary = join(c.root, "summary.md");
  const retro = join(c.root, "retro.md");

  writeFileSync(summary, "Shipped.\n");
  writeFileSync(retro, "The review caught a path that left the vault.\n");

  const preview = c.close({ file: summary, retro });

  assert.equal(preview.code, 3);
  assert.equal(preview.data.retro, "The review caught a path that left the vault.\n");
  assert.match(preview.hint ?? "", /--retro-file/);

  // The summary's own hash, without the retro, does not approve the close.
  const plain = c.close({ file: summary });

  assert.notEqual(plain.data.hash, preview.data.hash);
  assert.notEqual(c.close({ file: summary, retro, approve: plain.data.hash }).code, 0);

  const r = c.close({ file: summary, retro, approve: preview.data.hash });

  assert.equal(r.code, 0);
  assert.equal(r.data.retro, "in the note");
  assert.match(readFileSync(r.data.note.note, "utf8"), /## Retro\n\nThe review caught a path that left the vault\./);
});

test("without a retro the task closes with none, and says so; a retro with a secret stops the close before anything", (t) => {
  const c = merged(t, true);
  const retro = join(c.root, "retro.md");

  writeFileSync(retro, `token ghp_${"a1B2c3D4e5".repeat(4).slice(0, 36)}\n`);

  writeFileSync(join(c.root, "clean.md"), "Shipped.\n");
  assert.equal(c.close({ retro: join(c.root, "clean.md") }).data.retro, "Shipped.\n", "a retro with no summary has a preview of its own");
  assert.equal(c.state().state, "in_review");

  const refused = c.close({ retro });

  assert.notEqual(refused.code, 0);
  assert.equal(c.state().state, "in_review");
  assert.equal(c.files().length, 2, "only the retro files themselves");

  const r = c.close();

  assert.equal(r.code, 0);
  assert.match(r.data.retro, /^none/);
  assert.match(readFileSync(r.data.note.note, "utf8"), /## Retro\n\nnone/);
});

test("a retro given after the summary was posted is shown first, then added to the note that close wrote, only once", (t) => {
  const c = merged(t, true);
  const summary = join(c.root, "summary.md");
  const retro = join(c.root, "retro.md");

  writeFileSync(summary, "Shipped.\n");
  writeFileSync(retro, "A lesson.\n");
  assert.equal(c.close({ file: summary, approve: c.close({ file: summary }).data.hash }).code, 0);

  const preview = c.close({ file: summary, retro });

  assert.equal(preview.code, 3);
  assert.equal(preview.data.retro, "A lesson.\n");

  const r = c.close({ file: summary, retro, approve: preview.data.hash });

  assert.equal(r.code, 0);
  assert.equal(r.data.retro, "in the note");

  const text = readFileSync(r.data.note.note, "utf8");

  assert.match(text, /## Retro\n\nA lesson\.\n/);
  assert.equal(text.match(/^## Retro$/gm)?.length, 1);

  writeFileSync(retro, "Another lesson.\n");

  // Known before the preview: a note that holds a retro is not asked to take another.
  const again = c.close({ file: summary, retro });

  assert.equal(again.code, 3);
  assert.equal(again.data, undefined, "no preview, no hash");
  assert.match(again.error ?? "", /already holds a retro/);
  assert.equal(readFileSync(r.data.note.note, "utf8"), text);
});

test("a retro the scanner could not check in full says so in its preview and in the close's answer", (t) => {
  const c = merged(t, true);
  const bin = join(c.home, "bin");
  const summary = join(c.root, "summary.md");
  const retro = join(c.root, "retro.md");

  mkdirSync(bin);
  writeFileSync(join(bin, "gitleaks"), "#!/bin/sh\nexit 9\n", { mode: 0o755 });
  process.env.PATH = `${bin}:${process.env.PATH}`;
  writeFileSync(summary, "Shipped.\n");
  writeFileSync(retro, "A lesson.\n");

  const preview = c.close({ file: summary, retro });

  assert.match(preview.data.retroWarning, /the scanner failed/);
  assert.match(c.close({ file: summary, retro, approve: preview.data.hash }).data.retroWarning, /the scanner failed/);
});

test("with the approval policy, the retro goes with the closing summary and the answer names what it wrote and where", (t) => {
  const c = merged(t, true);
  const summary = join(c.root, "summary.md");
  const retro = join(c.root, "retro.md");

  c.config("approvals", "policy");
  writeFileSync(summary, "Shipped.\n");
  writeFileSync(retro, "A lesson.\n");

  const r = c.close({ file: summary, retro });

  assert.equal(r.code, 0, JSON.stringify(r));
  assert.equal(r.data.byPolicy, true);
  assert.deepEqual(r.data.retroByPolicy, { text: "A lesson.\n", note: r.data.note.note });
  assert.match(readFileSync(r.data.note.note, "utf8"), /## Retro\n\nA lesson\./);
});

test("a retro is never added to a note reached through a linked folder outside the vault", (t) => {
  const c = merged(t, true);
  const outside = tempDir(t);
  const note = join(outside, "6 - Elsewhere.md");

  writeFileSync(note, "# 6\n");
  mkdirSync(join(c.root, "lathe", "raw"), { recursive: true });
  symlinkSync(outside, join(c.root, "lathe", "raw", "Features"));
  writeFileSync(join(c.root, "summary.md"), "Shipped.\n");
  writeFileSync(join(c.root, "retro.md"), "A lesson.\n");

  const opts = { file: join(c.root, "summary.md"), retro: join(c.root, "retro.md") };
  const refused = c.close(opts);

  assert.equal(refused.code, 3);
  assert.match(refused.error ?? "", /link/);
  assert.equal(readFileSync(note, "utf8"), "# 6\n");

  // On a first close, a new note is not written through a linked category either.
  rmSync(note);

  const first = c.close(opts);

  assert.equal(first.code, 3);
  assert.equal(first.data, undefined, "a retro the new note could not take is refused before its preview");
  assert.match(first.error ?? "", /link/);

  const r = c.close({ file: opts.file, approve: c.close({ file: opts.file }).data.hash });

  assert.equal(r.data.note.note, "not written");
  assert.match(r.data.note.findings[0], /link/);
  assert.deepEqual(readdirSync(outside), []);
});

test("on a read-only tracker, the retro alone is previewed, then written to the note with its own hash", (t) => {
  const c = merged(t, true);
  const retro = join(c.root, "retro.md");
  const readOnly = { ...c.mem.hub, readOnly: true };

  writeFileSync(retro, "A lesson.\n");

  const preview = c.close({ retro }, readOnly);

  assert.equal(preview.code, 3);
  assert.equal(preview.data.retro, "A lesson.\n");
  assert.equal(c.state().state, "in_review", "nothing closed by the preview");

  const r = c.close({ retro, approve: preview.data.hash }, readOnly);

  assert.equal(r.code, 0, JSON.stringify(r));
  assert.equal(r.data.retro, "in the note");
  assert.match(readFileSync(r.data.note.note, "utf8"), /## Retro\n\nA lesson\./);
});

test("a retro is refused before its preview when the new note it would go in holds what the scanner refuses", (t) => {
  const c = merged(t, true);
  const retro = join(c.root, "retro.md");

  writeFileSync(join(c.dir(), "work.md"), `# 6\n\n## Evidence\n\ntoken ghp_${"a1B2c3D4e5".repeat(4).slice(0, 36)}\n`);
  writeFileSync(join(c.root, "summary.md"), "Shipped.\n");
  writeFileSync(retro, "A lesson.\n");

  const r = c.close({ file: join(c.root, "summary.md"), retro });

  assert.equal(r.code, 3);
  assert.equal(r.data, undefined, "no preview");
  assert.match(r.error ?? "", /work file/);
  assert.equal(c.state().state, "in_review");
});

test("on a tracker apart from the forge, a retro without a summary is bound to the closing note's preview and approved with it", (t) => {
  const c = merged(t, true);
  const retro = join(c.root, "retro.md");
  const apart = { ...c.mem.hub, name: "elsewhere" };

  writeFileSync(retro, "A lesson.\n");

  const preview = c.close({ retro }, apart);

  assert.equal(preview.code, 3);
  assert.equal(preview.data.retro, "A lesson.\n");
  assert.match(preview.data.text, /Pull request: /, "the closing note with the pull request's link");

  const r = c.close({ retro, approve: preview.data.hash }, apart);

  assert.equal(r.code, 0, JSON.stringify(r));
  assert.equal(r.data.retro, "in the note");
});
