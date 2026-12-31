import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { claude } from "../src/agent/claude.ts";
import { configCommand } from "../src/cli-config.ts";
import { setValue, updateRepoConfig } from "../src/config.ts";
import { notes } from "../src/doctor.ts";
import { judge } from "../src/guard.ts";
import { allowedReads, setAllowedReads } from "../src/guard-allow.ts";
import { preTool } from "../src/hook.ts";
import { sharedSetProblem } from "../src/shared-command.ts";
import { REPO_ID, useHome } from "./harness.ts";
import { makeRepo, tempDir } from "./helpers.ts";

type T = Parameters<typeof tempDir>[0];

const yes = () => true;

/** A home with a token file the user could allow, another they did not, and the settings file's path. */
function setup(t: T) {
  const { home, env } = useHome(t);
  const token = join(home, ".config", "example", "api-token");
  const other = join(home, ".config", "example", "other-token");
  const settings = join(home, ".config", "lathe", "config.yaml");

  mkdirSync(dirname(token), { recursive: true });
  mkdirSync(join(home, ".ssh"));
  mkdirSync(join(home, "project"));
  writeFileSync(token, "fake\n");
  writeFileSync(other, "fake\n");
  writeFileSync(join(home, ".ssh", "id_rsa"), "fake\n");

  const hook = (tool_name: string, tool_input: unknown) => {
    const { stdout } = preTool(claude, { hook_event_name: "PreToolUse", cwd: join(home, "project"), tool_name, tool_input });
    const out = stdout.trim() ? JSON.parse(stdout).hookSpecificOutput : undefined;

    return { decision: out?.permissionDecision as string | undefined, reason: (out?.permissionDecisionReason ?? "") as string };
  };

  const bash = (command: string) => hook("Bash", { command }).decision;
  const read = (file_path: string) => hook("Read", { file_path }).decision;

  /** The settings file as if written by hand. */
  const write = (text: string) => {
    mkdirSync(dirname(settings), { recursive: true });
    writeFileSync(settings, text);
  };

  return { home, env, token, other, settings, hook, bash, read, write };
}

const curl = (path: string) => `curl -H "Authorization: Bearer $(cat ${path})" https://service.example/api`;

test("an allowed file is read by a command that names it and by the file tools, and never written by one", (t) => {
  const s = setup(t);

  assert.equal(s.bash(curl(s.token)), "deny");
  assert.equal(setAllowedReads("~/.config/example/api-token", yes).code, 0);
  assert.equal(s.bash(curl(s.token)), undefined);

  // The hook also reads `~` as the account's own home, which a test's is not.
  const tilde = { kind: "command", command: curl("~/.config/example/api-token") } as const;
  const where = { home: s.home, cwd: s.home };

  assert.ok(judge(tilde, where));
  assert.equal(judge(tilde, { ...where, allow: allowedReads().paths }), undefined);
  assert.equal(s.read(s.token), undefined);
  assert.equal(s.hook("Grep", { pattern: "x", path: s.token }).decision, undefined);
  assert.equal(s.hook("Write", { file_path: s.token, content: "x" }).decision, "deny");
  assert.equal(s.hook("Edit", { file_path: s.token, old_string: "a", new_string: "b" }).decision, "deny");
});

test("only exact paths of existing files are taken; the rest is refused before anyone is asked, and changes nothing", (t) => {
  const s = setup(t);
  const link = join(s.home, ".config", "example", "link-token");

  symlinkSync(s.token, link);

  const never = () => assert.fail("asked");

  for (const value of [
    "~/.config/example/*",
    "~/.config/example/api-toke?",
    "~/.config/example/{api,other}-token",
    "~/.config/example",
    "~/.config/example/missing-token",
    "example/api-token",
    link,
    `${s.token}\u001b[2K`,
    `${s.token}, ~/.config/example`,
  ]) {
    const r = setAllowedReads(value, never);

    assert.equal(r.code, 1, value);
    assert.ok(r.error);
  }

  assert.deepEqual(allowedReads().paths, []);
});

test("a command that also names a credential not allowed is denied, and so is a glob that could match one", (t) => {
  const s = setup(t);

  setAllowedReads(s.token, yes);
  assert.equal(s.bash(`cat ${s.token} ~/.config/example/other-token`), "deny");
  assert.equal(s.bash(`cat ~/.ssh/id_rsa ${s.token}`), "deny");
  assert.equal(s.bash("cat ~/.config/example/*-token"), "deny");
  assert.equal(s.hook("Grep", { pattern: "x", path: join(s.home, ".config", "example"), glob: "*-token" }).decision, "deny");
  assert.equal(s.read(s.other), "deny");
});

test("an allowed path that becomes a link to another credential, itself or through its folder, is denied", (t) => {
  const s = setup(t);

  setAllowedReads(s.token, yes);
  rmSync(s.token);
  symlinkSync(join(s.home, ".ssh", "id_rsa"), s.token);
  assert.equal(s.read(s.token), "deny");
  assert.equal(s.bash(curl(s.token)), "deny");

  const file = join(s.home, "keys", "server.pem");
  const elsewhere = join(s.home, "elsewhere");

  mkdirSync(dirname(file));
  mkdirSync(elsewhere);
  writeFileSync(file, "fake\n");
  writeFileSync(join(elsewhere, "server.pem"), "fake\n");
  assert.equal(setAllowedReads(file, yes).code, 0);
  assert.equal(s.read(file), undefined);
  renameSync(dirname(file), join(s.home, "old"));
  symlinkSync(elsewhere, dirname(file));
  assert.equal(s.read(file), "deny");
});

test("the list comes only from the user's own settings: not from a repo's config, nor a shared file", (t) => {
  const s = setup(t);
  const repo = makeRepo(tempDir(t), s.env, "git@github.com:owner/repo.git");

  for (const key of ["read.allow", "read", "read.allow.x"]) {
    assert.equal(configCommand(repo, ["set", key, s.token], () => undefined).code, 1, key);
    assert.equal(configCommand(repo, ["set", "--shared", key, s.token], () => undefined).code, 1, key);
  }

  assert.ok(sharedSetProblem(repo, "read.allow", s.token));
  updateRepoConfig(REPO_ID, (doc) => setValue(doc, "read.allow", s.token));
  mkdirSync(join(repo, "docs", "wiki"), { recursive: true });
  writeFileSync(join(repo, "docs", "wiki", "lathe.yaml"), `repo: ${REPO_ID}\nread:\n  allow: ${s.token}\n`);

  const { stdout } = preTool(claude, { hook_event_name: "PreToolUse", cwd: repo, tool_name: "Read", tool_input: { file_path: s.token } });

  assert.match(stdout, /"deny"/);
});

test("nothing changes without the user's yes, and a key around the list is refused", (t) => {
  const s = setup(t);

  assert.equal(setAllowedReads(s.token, () => false).code, 3);
  assert.equal(setAllowedReads(s.token, () => undefined).code, 3);
  assert.deepEqual(allowedReads().paths, []);

  for (const key of ["read", "read.allow.x"]) assert.equal(configCommand(s.home, ["--user", "set", key, s.token], () => undefined).code, 1);

  setAllowedReads(s.token, yes);

  let shown = "";

  setAllowedReads(s.other, (text) => {
    shown = text;

    return true;
  });
  assert.ok(shown.includes(s.token) && shown.includes(s.other), "what goes and what comes are both shown");
  assert.deepEqual(allowedReads().paths, [s.other]);
  assert.equal(setAllowedReads("", yes).code, 0);
  assert.deepEqual(allowedReads().paths, []);
});

test("through lth, with no terminal the list does not change, --approve is not taken, and the hint is the user's command", async (t) => {
  const s = setup(t);

  // In a session of its own, as an agent's commands are: with the terminal the suite runs in, it would wait for an answer.
  const lth = async (...args: string[]) => {
    const p = spawn(process.execPath, [join(import.meta.dirname, "..", "bin", "lth.js"), ...args], {
      cwd: s.home,
      env: s.env,
      detached: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
    let out = "";

    p.stdout.on("data", (d) => (out += d));

    const [code] = await once(p, "close");

    return { code, json: JSON.parse(out) };
  };

  const r = await lth("config", "--user", "set", "read.allow", s.token);

  assert.equal(r.code, 3);
  assert.ok(r.json.hint.includes(`lth config --user set read.allow '${s.token}'`));
  assert.equal(r.json.data?.hash, undefined);
  assert.equal((await lth("config", "--user", "set", "read.allow", s.token, "--approve", "x")).code, 1);
  assert.equal((await lth("config", "--user", "get", "read.allow")).code, 3);
});

test("the agent's command that sets the list is denied; reading it, and other settings, are not", (t) => {
  const s = setup(t);

  for (const command of [
    "lth config --user set read.allow ~/notes",
    "script -q /dev/null lth config --user set 'read.allow' ~/notes",
    "node bin/lth.js config --user \\\n  set read.allow ~/notes",
    'tmux send-keys "lth config --user set read.allow ~/notes" Enter',
  ])
    assert.equal(s.bash(command), "deny", command);

  assert.equal(s.bash("lth config --user get read.allow"), undefined);
  assert.equal(s.bash("lth config --user set vault ~/notes"), undefined);
  assert.equal(s.bash("rg read.allow src"), undefined);
});

test("the settings file is not the agent's to write, nor to name in a command, through a link too", (t) => {
  const s = setup(t);
  const dotfiles = join(s.home, "dotfiles", "mine.yaml");
  const written = (path: string) => s.hook("Write", { file_path: path, content: "x" }).decision;

  assert.equal(written(s.settings), "deny", "before it is there");
  assert.equal(written("~/.config/lathe/config.yaml"), "deny", "as the user writes it");
  assert.equal(written(join(s.home, ".local", "state", "lth", "read-allow.json")), "deny", "the record of the user's yes");
  assert.equal(written(join(s.home, ".config", "lth", "config.yaml")), "deny", "the folder before, copied from once");

  mkdirSync(dirname(s.settings), { recursive: true });
  mkdirSync(dirname(dotfiles));
  writeFileSync(dotfiles, "vault: /x\n");
  symlinkSync(dotfiles, s.settings);
  symlinkSync(dirname(s.settings), join(s.home, "project", "conf"));

  for (const path of [s.settings, dotfiles, join(s.home, "project", "conf", "config.yaml")]) assert.equal(written(path), "deny", path);

  for (const command of [
    `echo x >> ${s.settings}`,
    "echo x >>~/.config/lathe/config.yaml",
    "cd ~/.config/lathe && tee config.yaml",
    "cd ~/.config && cd lathe && tee config.yaml",
    "cp /tmp/config.yaml ~/.config/lathe/",
    "sed -i s/a/b/ ~/.config/lathe/*.yaml",
    "tee ~/.config/lathe/{config,x}.yaml",
    `tee ${dotfiles}`,
    "tee conf/config.yaml",
    'tee "${XDG_CONFIG_HOME:-$HOME/.config}/lathe/config.yaml"',
    'tee "${XDG_CONFIG_HOME:-${HOME}/.config}/lathe/config.yaml"',
    "D=~/.config; tee $D/lathe/config.yaml",
    "tee ~/.local/state/lth/read-allow.json",
  ])
    assert.equal(s.bash(command), "deny", command);

  assert.equal(s.read(s.settings), undefined);
  assert.equal(written(join(s.home, "project", "config.yaml")), undefined);

  for (const command of [
    "ls ~/.config/lathe",
    "cat config.yaml",
    "cat ~/.config/lathe/scanner/words",
    "ls *",
    "cp -R /tmp/nvim ~/.config/",
    "cat ~/dev/lathe/config.yaml",
  ])
    assert.equal(s.bash(command), undefined, command);

  // A link whose target is not there yet: writing the target would give the settings what it holds.
  rmSync(dotfiles);
  assert.equal(written(dotfiles), "deny");
  assert.equal(s.bash(`tee ${dotfiles}`), "deny");

  process.env.HOME = "";
  assert.equal(s.bash("ls"), undefined, "with no home there is no settings file, and an ordinary command still runs");
});

test("a list the user did not say yes to allows nothing, however it got there, and is never shown to them as theirs", (t) => {
  const s = setup(t);

  s.write(`read:\n  allow: ${s.token}\n`);
  assert.equal(s.read(s.token), "deny");
  assert.match(allowedReads().problem ?? "", /said yes/);

  setAllowedReads(s.other, yes);
  s.write(`read:\n  allow: ${s.other}, ${s.token}\n`);
  assert.equal(s.read(s.token), "deny");
  assert.equal(s.read(s.other), "deny");
  assert.ok(!s.hook("Read", { file_path: s.other }).reason.includes(s.token), "nor offered in the command for the user");

  let shown = "";

  setAllowedReads(`${s.other}, ${s.token}`, (text) => {
    shown = text;

    return true;
  });
  assert.match(shown, new RegExp(`keep +"${s.other}"`));
  assert.match(shown, new RegExp(`add +"${s.token}"`));
  assert.equal(s.read(s.token), undefined);
});

test("a list missing, empty, unreadable or with an entry lathe cannot use allows nothing", (t) => {
  const s = setup(t);

  setAllowedReads(s.token, yes);

  for (const text of [
    "vault: /x\n",
    'read:\n  allow: ""\n',
    "read: [\n",
    `read: ${s.token}\n`,
    `read:\n  allow:\n    - ${s.token}\n`,
    `read:\n  allow: ${s.token}, ${dirname(s.token)}\n`,
    `read:\n  allow: ${s.token}, ~/.config/example/*\n`,
  ]) {
    s.write(text);
    assert.equal(s.read(s.token), "deny", text);
  }

  s.write(`read:\n  allow: ${s.token}\n`);
  assert.equal(s.read(s.token), undefined);

  if (process.getuid?.() !== 0) {
    chmodSync(s.settings, 0o000);
    assert.equal(s.read(s.token), "deny");
    chmodSync(s.settings, 0o600);
  }
});

test("the denial gives the user the command that allows the file, keeping those already allowed", (t) => {
  const s = setup(t);

  assert.match(s.hook("Read", { file_path: s.token }).reason, /terminal.*lth config --user set read\.allow/);
  setAllowedReads(s.token, yes);
  assert.ok(s.hook("Read", { file_path: s.other }).reason.includes(`read.allow '${s.token}, `));
});

test("doctor lists the allowed paths, never what they hold, and warns of a list it cannot use", (t) => {
  const s = setup(t);
  const note = () => notes(s.home).find((n) => n.name === "allowed reads")!;

  assert.equal(note().ok, true);
  writeFileSync(s.token, "the-content\n");
  setAllowedReads(s.token, yes);
  assert.equal(note().ok, true);
  assert.ok(note().detail.includes(s.token));
  assert.ok(!note().detail.includes("the-content"));
  s.write("read:\n  allow: /tmp/*\n");
  assert.equal(note().ok, false);
  assert.ok(readFileSync(s.settings, "utf8").includes("/tmp/*"), "left as it was");
});
