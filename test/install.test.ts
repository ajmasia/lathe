import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { installer } from "./harness.ts";
import { isolatedEnv, lth, makeRepo, tempDir } from "./helpers.ts";
import { claude, managedSettingsFiles } from "../src/agent/claude.ts";

const settingsOf = (home: string) => join(home, ".claude", "settings.json");
const read = (file: string) => JSON.parse(readFileSync(file, "utf8"));

function setup(t: Parameters<typeof tempDir>[0]) {
  const home = tempDir(t);
  const env = isolatedEnv(home);
  const repo = makeRepo(tempDir(t), env, "git@github.com:owner/repo.git");

  return { home, env, repo };
}

test("install backs up the settings first, says where, and keeps what was there", (t) => {
  const { home, env, repo } = setup(t);
  const original = { model: "x", hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "mine" }] }] } };

  mkdirSync(join(home, ".claude"));
  writeFileSync(settingsOf(home), JSON.stringify(original));

  const r = lth(repo, env, "install");

  assert.equal(r.code, 0);
  assert.equal(r.json.data.changed, true);
  assert.deepEqual(read(r.json.data.backup), original);
  assert.equal(statSync(r.json.data.backup).mode & 0o777, 0o600);

  const settings = read(settingsOf(home));
  const entries = settings.hooks.PreToolUse;

  assert.equal(settings.model, "x");
  assert.equal(entries.length, 3);
  assert.equal(entries[0].hooks[0].command, "mine");
  assert.match(entries[2].hooks[0].command, /hook pre-tool/);
  assert.equal(entries[2].hooks[0].onFailure, "block");
  assert.ok(entries[2].hooks[0].timeout <= 10);

  // The tools the read hook does not judge are only noted (#328): between the two, every tool, once.
  assert.match(entries[1].hooks[0].command, /hook tool-call/);
  assert.equal(entries[1].hooks[0].onFailure, undefined);

  for (const tool of ["Read", "Bash", "Monitor", "NotebookEdit", "WebFetch", "mcp__db__Read", "Task"])
    assert.notEqual(new RegExp(entries[1].matcher).test(tool), entries[2].matcher.split("|").includes(tool), tool);
});

test("install twice changes nothing the second time", (t) => {
  const { home, env } = setup(t);

  installer(env, "install");

  const first = readFileSync(settingsOf(home), "utf8");
  const again = installer(env, "install");

  assert.equal(again.json.data.changed, false);
  assert.equal(readFileSync(settingsOf(home), "utf8"), first);
});

test("uninstall leaves the settings as they were before install", (t) => {
  const { home, env } = setup(t);
  const original = { model: "x", hooks: { Stop: [{ hooks: [{ type: "command", command: "s" }] }] } };

  mkdirSync(join(home, ".claude"));
  writeFileSync(settingsOf(home), JSON.stringify(original));
  installer(env, "install");

  const r = installer(env, "uninstall");

  assert.equal(r.json.data.changed, true);
  assert.ok(existsSync(r.json.data.backup));
  assert.deepEqual(read(settingsOf(home)), original);
});

test("uninstall removes a settings file lathe created", (t) => {
  const { home, env } = setup(t);

  installer(env, "install");
  assert.ok(existsSync(settingsOf(home)));
  installer(env, "uninstall");

  assert.ok(!existsSync(settingsOf(home)));
  assert.equal(installer(env, "uninstall").json.data.changed, false);
});

test("a broken settings file is refused with a hint and left alone", (t) => {
  const { home, env } = setup(t);

  mkdirSync(join(home, ".claude"));
  writeFileSync(settingsOf(home), "{ broken");

  const r = installer(env, "install");

  assert.equal(r.code, 1);
  assert.match(r.json.hint ?? "", /fix the file/);
  assert.equal(readFileSync(settingsOf(home), "utf8"), "{ broken");
});

test("doctor reports the read hook and the network sandbox", (t) => {
  const { home, env, repo } = setup(t);
  const hookCheck = () => lth(repo, env, "doctor").json.data.readiness.find((c: { name: string }) => c.name === "read hook");

  assert.equal(hookCheck().ok, false);
  assert.match(hookCheck().detail, /lth install/);
  installer(env, "install");
  assert.equal(hookCheck().ok, true);

  const sandbox = () => lth(repo, env, "doctor").json.data.notes.find((c: { name: string }) => c.name === "network sandbox");

  assert.equal(sandbox().ok, false);

  const settings = read(settingsOf(home));

  writeFileSync(settingsOf(home), JSON.stringify({ ...settings, sandbox: { enabled: true } }));
  assert.equal(sandbox().ok, true);

  const overlap = () => lth(repo, env, "doctor").json.data.notes.find((c: { name: string }) => c.name === "overlapping skills");

  assert.equal(overlap().ok, true);
  writeFileSync(settingsOf(home), JSON.stringify({ ...settings, enabledPlugins: { "ai-rig@ai-rig": true } }));
  assert.equal(overlap().ok, false);
  assert.match(overlap().detail, /ai-rig@ai-rig/);
});

test("doctor asks the installed hook whether it guards git, and says when its copy of lathe is older than the guard", (t) => {
  const { home, env, repo } = setup(t);
  const guard = () => lth(repo, env, "doctor").json.data.readiness.find((c: { name: string }) => c.name === "git guard");

  installer(env, "install");
  assert.equal(guard().ok, false, "the guard holds only in a repo with a config");
  assert.match(guard().detail, /lth config set/);

  lth(repo, env, "config", "set", "tracker.kind", "github");
  assert.equal(guard().ok, true);
  installer(env, "uninstall");
  assert.equal(guard().ok, false, "nothing installed");
  installer(env, "install");

  const runs = (code: string) => {
    const bin = join(home, "lth.js");
    const settings = read(settingsOf(home));

    writeFileSync(bin, code);
    settings.hooks.PreToolUse.at(-1).hooks[0].command = `'${process.execPath}' '${bin}' hook pre-tool`;
    writeFileSync(settingsOf(home), JSON.stringify(settings));
  };

  runs("process.exit(0);\n");
  assert.equal(guard().ok, false, "a copy that refuses no merge");
  assert.match(guard().detail, /lth install/);

  runs("process.exit(2);\n");
  assert.equal(guard().ok, false, "a hook that refuses everything is broken, not guarding");
});

test("doctor says when the organisation runs only its own hooks", (t) => {
  const { home, env, repo } = setup(t);

  installer(env, "install");
  writeFileSync(join(home, ".claude", "remote-settings.json"), JSON.stringify({ allowManagedHooksOnly: true }));

  const check = lth(repo, env, "doctor").json.data.readiness.find((c: { name: string }) => c.name === "read hook");

  assert.equal(check.ok, false);
  assert.match(check.detail, /managed/);
});

test("only the agent adapters name an agent's tools or files", () => {
  const src = join(import.meta.dirname, "..", "src");
  const files = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)]));
  const agentWords =
    /PreToolUse|\bSessionStart\b|hookSpecificOutput|autoCompactWindow|\bPreCompact\b|stop_hook_active|UserPromptSubmit|transcript_path|\.claude\b|"Read"|"Bash"|"Grep"|"Glob"|CLAUDE_CONFIG_DIR|generated with \\\[\?claude/;

  for (const file of files(src)) {
    if (/[\\/]src[\\/]agent[\\/]claude(-[a-z]+)?\.ts$/.test(file)) continue;

    assert.doesNotMatch(readFileSync(file, "utf8"), agentWords, file);
  }
});

const hookCheckOf = (repo: string, env: NodeJS.ProcessEnv) =>
  lth(repo, env, "doctor").json.data.readiness.find((c: { name: string }) => c.name === "read hook");

test("a symlinked settings file stays a link through install and uninstall", (t) => {
  const { home, env } = setup(t);
  const target = join(tempDir(t), "settings.json");

  writeFileSync(target, JSON.stringify({ model: "x" }));
  mkdirSync(join(home, ".claude"));
  symlinkSync(target, settingsOf(home));

  installer(env, "install");
  assert.ok(lstatSync(settingsOf(home)).isSymbolicLink());
  assert.match(readFileSync(target, "utf8"), /hook pre-tool/);

  installer(env, "uninstall");
  assert.ok(lstatSync(settingsOf(home)).isSymbolicLink());
  assert.deepEqual(read(target), { model: "x" });
});

test("uninstall removes only the settings file lathe created, not another one", (t) => {
  const { home, env } = setup(t);
  const other = join(home, "claude-work");

  installer({ ...env, CLAUDE_CONFIG_DIR: other }, "install");
  mkdirSync(join(home, ".claude"));
  writeFileSync(settingsOf(home), "{}");
  installer(env, "install");
  installer(env, "uninstall");

  assert.ok(existsSync(settingsOf(home)));

  installer({ ...env, CLAUDE_CONFIG_DIR: other }, "uninstall");
  assert.ok(!existsSync(join(other, "settings.json")));
});

test("doctor says when the settings turn every hook off", (t) => {
  const { home, env, repo } = setup(t);

  installer(env, "install");
  writeFileSync(settingsOf(home), JSON.stringify({ ...read(settingsOf(home)), disableAllHooks: true }));

  const check = hookCheckOf(repo, env);

  assert.equal(check.ok, false);
  assert.match(check.detail, /disableAllHooks/);
});

test("doctor says when the installed hook command can no longer start", (t) => {
  const { home, env, repo } = setup(t);

  installer(env, "install");

  const settings = read(settingsOf(home));
  const ours = settings.hooks.PreToolUse.at(-1).hooks[0];

  ours.command = ours.command.replace(/^'[^']*'/, "'/nonexistent/node'");
  writeFileSync(settingsOf(home), JSON.stringify(settings));

  const check = hookCheckOf(repo, env);

  assert.equal(check.ok, false);
  assert.match(check.detail, /lth install/);
});

test("managed settings are looked for where each system keeps them", () => {
  assert.ok(managedSettingsFiles("linux").includes("/etc/claude-code/managed-settings.json"));
  assert.ok(managedSettingsFiles("darwin").includes("/Library/Application Support/ClaudeCode/managed-settings.json"));
  assert.ok(managedSettingsFiles("win32").some((f) => f.endsWith("managed-settings.json")));
});

test("a subagent gets only the tools it is given", () => {
  const command = claude.subagentCommand({ system: "s", tools: ["Read", "Grep"] });

  assert.ok(command.includes("--tools=Read,Grep"));
  assert.ok(command.includes("--allowedTools=Read,Grep"));
});

test("a subagent with no tools gets none, no MCP server and no session kept", () => {
  const command = claude.subagentCommand({ system: "s", tools: [] });

  assert.ok(command.includes("--tools="));
  assert.ok(!command.some((a) => a.startsWith("--allowedTools")));
  assert.ok(command.includes("--strict-mcp-config"));
  assert.ok(command.includes("--no-session-persistence"));
});

test("a subagent starts without the user's own instructions, memory or hooks", () => {
  assert.ok(claude.subagentCommand({ system: "s", tools: [] }).includes("--safe-mode"));
});

test("a prompt that starts with a dash is never read as an option", () => {
  assert.ok(claude.subagentCommand({ system: "---\nx", tools: [] }).includes("--system-prompt=---\nx"));
  assert.equal(claude.sessionCommand({ prompt: "-x" }).at(-2), "--");
});

test("doctor reads the repo's own settings: hooks turned off there fail, a sandbox turned off there is reported", (t) => {
  const { home, env, repo } = setup(t);

  installer(env, "install");
  writeFileSync(settingsOf(home), JSON.stringify({ ...read(settingsOf(home)), sandbox: { enabled: true } }));
  mkdirSync(join(repo, ".claude"));
  writeFileSync(join(repo, ".claude", "settings.local.json"), JSON.stringify({ sandbox: { enabled: false } }));

  const doctor = () => lth(repo, env, "doctor").json.data;

  assert.equal(doctor().notes.find((c: { name: string }) => c.name === "network sandbox").ok, false);

  writeFileSync(join(repo, ".claude", "settings.json"), JSON.stringify({ disableAllHooks: true }));

  const check = doctor().readiness.find((c: { name: string }) => c.name === "read hook");

  assert.equal(check.ok, false);
  assert.match(check.detail, /disableAllHooks/);
});

test("each settings file lathe created is remembered, so uninstalling any of them removes it", (t) => {
  const { home, env } = setup(t);
  const a = join(home, "a");
  const b = join(home, "b");

  installer({ ...env, CLAUDE_CONFIG_DIR: a }, "install");
  installer({ ...env, CLAUDE_CONFIG_DIR: b }, "install");
  installer({ ...env, CLAUDE_CONFIG_DIR: a }, "uninstall");
  assert.ok(!existsSync(join(a, "settings.json")));

  installer({ ...env, CLAUDE_CONFIG_DIR: b }, "uninstall");
  assert.ok(!existsSync(join(b, "settings.json")));
});

test("the hook covers every tool that runs shell commands, and doctor asks for a reinstall when the entry is older", (t) => {
  const { home, env, repo } = setup(t);

  installer(env, "install");

  const settings = read(settingsOf(home));
  const ours = settings.hooks.PreToolUse.at(-1);

  assert.match(ours.matcher, /\bMonitor\b/);
  assert.match(ours.matcher, /\bPowerShell\b/);

  ours.matcher = "Read|Bash";
  writeFileSync(settingsOf(home), JSON.stringify(settings));

  const check = hookCheckOf(repo, env);

  assert.equal(check.ok, false);
  assert.match(check.detail, /lth install/);
});
