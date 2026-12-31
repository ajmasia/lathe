import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { claude } from "../src/agent/claude.ts";
import { getValue, readRepoConfig, readUserConfig, setValue, updateRepoConfig } from "../src/config.ts";
import { notes } from "../src/doctor.ts";
import { gitGuardProblem } from "../src/gitguard.ts";
import { preTool } from "../src/hook.ts";
import { privateOf } from "../src/scanner.ts";
import { hasRepoConfig, movedNotice, settingsDir, SettingsError } from "../src/settings.ts";
import { installer } from "./harness.ts";
import { git, isolatedEnv, lth, lthAsync, makeRepo, tempDir } from "./helpers.ts";

const ID = "github.com/owner/repo";
const ORIGIN = "https://github.com/owner/repo.git";

/** A home with settings in the old folder only, set on process.env for the test. */
function setup(t: TestContext, old: Record<string, string> = SETTINGS) {
  const home = tempDir(t);
  const env = isolatedEnv(home);
  const from = join(home, ".config", "lth");
  const to = join(home, ".config", "lathe");
  const saved = { ...process.env };

  t.after(() => {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];

    Object.assign(process.env, saved);
  });

  Object.assign(process.env, env);
  delete process.env.XDG_DATA_HOME;
  write(from, old);

  return { home, env, from, to };
}

const SETTINGS = {
  "config.yaml": "# mine\nvault: /v\n",
  "repos/github.com/owner/repo.yaml": "tracker: github\ngit:\n  base: dev\n",
  "scanner/words": "Project Falcon\n",
  "scanner/allow": "owner\n",
};

function write(dir: string, files: Record<string, string>): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text, { mode: 0o600 });
  }
}

/** Every path under `dir`, with its content or where it links, its permissions and when it changed. */
function picture(dir: string): Record<string, string> {
  return Object.fromEntries(
    readdirSync(dir, { recursive: true, withFileTypes: true }).map((entry) => {
      const file = join(entry.parentPath, entry.name);
      const stat = lstatSync(file);
      const holds = stat.isSymbolicLink() ? readlinkSync(file) : stat.isFile() ? readFileSync(file, "utf8") : "";

      return [file, `${stat.mode} ${stat.mtimeMs} ${holds}`];
    }),
  );
}

const settingsNote = (cwd: string) => notes(cwd).find((n) => n.name === "settings folder")!;

test("the first command copies the old folder's settings, says so once and leaves the old folder as it was", (t) => {
  const { home, env, from, to } = setup(t);
  const repo = makeRepo(mkdirs(home, "r"), env, ORIGIN);

  chmodSync(join(from, "scanner", "words"), 0o644);
  chmodSync(join(from, "scanner"), 0o750);

  const before = picture(from);
  const first = lth(repo, env, "config", "get", "git.base");
  const second = lth(repo, env, "config", "--user", "get", "vault");

  assert.equal(first.json.data.value, "dev");
  assert.equal(second.json.data.value, "/v");
  assert.ok((first.json as { notice?: string }).notice?.includes(from));
  assert.equal((second.json as { notice?: string }).notice, undefined);

  for (const [path, text] of Object.entries(SETTINGS)) assert.equal(readFileSync(join(to, path), "utf8"), text);

  const mode = (path: string) => statSync(join(to, path)).mode & 0o777;

  assert.deepEqual([mode("config.yaml"), mode("scanner/words"), mode("scanner")], [0o600, 0o644, 0o750]);
  assert.deepEqual(picture(from), before);
});

function mkdirs(...path: string[]): string {
  const dir = join(...path);

  mkdirSync(dir, { recursive: true });

  return dir;
}

test("the install an update runs leaves the notice to the user's next command", (t) => {
  const { home, env, to } = setup(t);
  const inner = lth(home, { ...env, LTH_INSTALLER: "1" }, "config", "--user", "get", "vault");
  const next = lth(home, env, "help");

  assert.ok(existsSync(join(to, "config.yaml")));
  assert.equal((inner.json as { notice?: string }).notice, undefined);
  assert.ok((next.json as { notice?: string }).notice);
});

test("a new machine gets only the new folder, and nothing is said", (t) => {
  const { home, env, from, to } = setup(t, {});
  const repo = makeRepo(mkdirs(home, "r"), env, ORIGIN);
  const set = lth(repo, env, "config", "set", "git.base", "dev");

  assert.equal(set.json.data.file, join(to, "repos", ID + ".yaml"));
  assert.equal((set.json as { notice?: string }).notice, undefined);
  assert.ok(!existsSync(from));
});

test("once copied, a setting changed or removed in the new folder stays so", (t) => {
  const { from, to } = setup(t);

  updateRepoConfig(ID, (doc) => setValue(doc, "git.base", "next"));
  rmSync(join(to, "scanner", "allow"));

  assert.equal(getValue(readRepoConfig(ID), "git.base"), "next");
  assert.deepEqual(privateOf(from, "/h").allow, []);
  assert.match(readFileSync(join(from, "repos", ID + ".yaml"), "utf8"), /base: dev/);
});

test("a file with different content in both folders stops lathe, named, with neither changed", (t) => {
  const { from, to } = setup(t);

  write(to, { "scanner/words": "Project Heron\n", "config.yaml": SETTINGS["config.yaml"] });

  const before = [picture(from), picture(to)];

  assert.throws(
    () => readUserConfig(),
    (e) => e instanceof SettingsError && e.code === 3 && e.message.includes("scanner/words") && !e.message.includes("config.yaml"),
  );
  assert.deepEqual([picture(from), picture(to)], before);

  // The way on the hint gives.
  rmSync(join(from, "scanner", "words"));

  assert.deepEqual(privateOf(from, "/h").words, ["Project Heron"]);
  assert.equal(getValue(readRepoConfig(ID), "git.base"), "dev");
});

test("a copy that stopped halfway is taken up, whatever it left", (t) => {
  const { to } = setup(t);

  write(to, { "config.yaml": SETTINGS["config.yaml"], "scanner/words.0f.tmp": "Proj" });

  assert.equal(getValue(readUserConfig(), "vault"), "/v");
  assert.deepEqual(privateOf(to, "/h").words, ["Project Falcon"]);
});

test("a copy that fails is an error, never a run without the settings", { skip: process.getuid?.() === 0 }, (t) => {
  const { from, to } = setup(t);

  chmodSync(join(from, "scanner", "words"), 0);

  assert.throws(() => privateOf(from, "/h"), SettingsError);
  assert.ok(!existsSync(join(to, "scanner", "words")));

  chmodSync(join(from, "scanner", "words"), 0o600);

  assert.deepEqual(privateOf(from, "/h").words, ["Project Falcon"]);
});

test("commands at once lose no setting, and one of them tells", async (t) => {
  const { home, env, to } = setup(t);
  const repo = makeRepo(mkdirs(home, "r"), env, ORIGIN);
  const runs = await Promise.all([1, 2, 3, 4, 5, 6].map((n) => lthAsync(repo, env, "config", "set", `k${n}`, String(n))));

  assert.deepEqual(
    runs.map((r) => r.code),
    [0, 0, 0, 0, 0, 0],
  );
  assert.equal(runs.filter((r) => (r.json as { notice?: string }).notice).length, 1);

  const doc = readRepoConfig(ID);

  assert.equal(getValue(doc, "git.base"), "dev");
  for (const n of [1, 2, 3, 4, 5, 6]) assert.equal(getValue(doc, `k${n}`), String(n));

  assert.deepEqual(
    readdirSync(to, { recursive: true }).filter((f) => String(f).endsWith(".tmp")),
    [],
  );
});

test("the hook scans with the old folder's lists, and denies while they cannot be brought over", (t) => {
  const { home, env, to } = setup(t);
  const repo = makeRepo(mkdirs(home, "r"), env, ORIGIN);
  const commit = () =>
    preTool(claude, { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "git commit -m plan" }, cwd: repo });

  git(repo, env, "checkout", "-q", "-b", "feat/1-plan");
  writeFileSync(join(repo, "plan.md"), "for project falcon\n");
  git(repo, env, "add", "plan.md");
  write(to, { "scanner/words": "another\n" });

  const unsettled = JSON.stringify(commit());

  assert.match(unsettled, /deny/);
  assert.match(unsettled, /scanner\/words/);

  rmSync(join(to, "scanner", "words"));

  assert.match(JSON.stringify(commit()), /a word from the user's list/);
});

test("the git guard holds while the settings cannot be brought over", (t) => {
  const { home, env, to } = setup(t);
  const repo = makeRepo(mkdirs(home, "r"), env, ORIGIN);

  write(to, { "config.yaml": "vault: /other\n" });

  assert.ok(hasRepoConfig(ID));
  assert.ok(gitGuardProblem("git push --force origin feat/x", repo));
});

test("a token in the new folder stays as it is, unread by the copy", { skip: process.getuid?.() === 0 }, (t) => {
  const { home, env, to } = setup(t);
  const repo = makeRepo(mkdirs(home, "r"), env, ORIGIN);
  const token = join(to, "clickup-token");

  write(to, { "clickup-token": "pk_the_users_own\n" });
  // Unreadable: a copy that opened it would fail.
  chmodSync(token, 0);

  const r = lth(repo, env, "config", "get", "git.base");

  assert.equal(r.json.data.value, "dev");
  assert.ok(!(JSON.stringify(r.json) + r.stderr).includes("pk_the_users_own"));

  chmodSync(token, 0o600);

  assert.equal(readFileSync(token, "utf8"), "pk_the_users_own\n");
});

test("a config that links to the user's dotfiles stays a link; one that links inside the old folder is copied", (t) => {
  const { home, from, to } = setup(t);
  const dotfiles = mkdirs(home, "dotfiles");

  writeFileSync(join(dotfiles, "lathe.yaml"), "vault: /dot\n");
  rmSync(join(from, "config.yaml"));
  symlinkSync("../../dotfiles/lathe.yaml", join(from, "config.yaml"));
  rmSync(join(from, "scanner", "allow"));
  symlinkSync("words", join(from, "scanner", "allow"));

  assert.equal(getValue(readUserConfig(), "vault"), "/dot");
  assert.equal(readlinkSync(join(to, "config.yaml")), join(dotfiles, "lathe.yaml"));
  assert.ok(lstatSync(join(to, "scanner", "allow")).isFile());
});

test("two names of one folder are left alone, and doctor says to keep it", (t) => {
  const { home, from, to } = setup(t);

  symlinkSync("lth", to);

  const before = picture(from);

  assert.equal(getValue(readUserConfig(), "vault"), "/v");
  assert.deepEqual(picture(from), before);
  assert.match(settingsNote(home).detail, /same folder: keep it/);
});

test("doctor says when the old folder can be removed, and when not yet", (t) => {
  const { home, from, to } = setup(t);
  const note = () => settingsNote(home);

  settingsDir();
  assert.ok(movedNotice());
  assert.match(note().detail, /you can remove it$/);

  write(from, { "tools/jira/secret": "x" });
  assert.match(note().detail, /look at it first: tools/);

  // The installed copy is from before the move.
  const runtimes = join(home, ".local", "share", "lth", "runtime");

  write(runtimes, { "installed.json": '{"current":"abc"}', "abc/src/cli.ts": "" });
  assert.equal(note().ok, false);
  write(runtimes, { "abc/src/settings.ts": "" });

  writeFileSync(join(from, "scanner", "words"), "Project Heron\n");
  assert.equal(note().ok, false);
  assert.match(note().detail, /scanner\/words/);

  rmSync(join(to, "scanner"), { recursive: true });
  symlinkSync("../lth/scanner", join(to, "scanner"));
  assert.match(note().detail, /^keep .*scanner/);

  rmSync(join(to, "scanner"));
  rmSync(from, { recursive: true });
  assert.equal(note().ok, true);
});

test("doctor names the files that differ, and still answers", (t) => {
  const { home, env, to } = setup(t);
  const repo = makeRepo(mkdirs(home, "r"), env, ORIGIN);

  write(to, { "config.yaml": "vault: /other\n" });

  const r = lth(repo, env, "doctor");

  assert.equal(r.code, 3);
  assert.match(r.json.data.notes.find((n: { name: string }) => n.name === "settings folder").detail, /different content: config\.yaml/);
});

test("while the folders disagree, doctor says the installed guard holds, and never to run lth config set", (t) => {
  const { home, env, from, to } = setup(t, {});
  const repo = makeRepo(mkdirs(home, "r"), env, ORIGIN);
  const doctor = () => lth(repo, env, "doctor");
  const guard = (r: ReturnType<typeof doctor>) => r.json.data.readiness.find((c: { name: string }) => c.name === "git guard");

  installer(env, "install");
  write(from, { "config.yaml": "vault: /a\n" });
  write(to, { "config.yaml": "vault: /b\n" });

  const unknown = doctor();

  assert.equal(guard(unknown).ok, false, "no config for this repo in either folder");
  assert.doesNotMatch(guard(unknown).detail + unknown.json.hint, /lth config set/);

  write(from, { [`repos/${ID}.yaml`]: "tracker: github\n" });

  const set = doctor();

  assert.equal(set.code, 3);
  assert.equal(guard(set).ok, true, guard(set).detail);
  assert.doesNotMatch(set.json.hint ?? "", /lth config set/);
});
