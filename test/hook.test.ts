import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { userInfo } from "node:os";
import { join } from "node:path";
import { isolatedEnv, tempDir } from "./helpers.ts";

const bin = join(import.meta.dirname, "..", "bin", "lth.js");

interface HookAnswer {
  status: number | null;
  stdout: string;
  stderr: string;
  decision?: string;
  reason?: string;
}

function hook(home: string, input: string, extra: NodeJS.ProcessEnv = {}): HookAnswer {
  const r = spawnSync(process.execPath, [bin, "hook", "pre-tool"], { input, env: { ...isolatedEnv(home), ...extra }, encoding: "utf8" });
  let decision: string | undefined;
  let reason: string | undefined;

  if (r.stdout.trim()) {
    const out = JSON.parse(r.stdout).hookSpecificOutput;

    decision = out?.permissionDecision;
    reason = out?.permissionDecisionReason;
  }

  return { status: r.status, stdout: r.stdout, stderr: r.stderr, decision, reason };
}

const call = (home: string, tool_name: string, tool_input: unknown) =>
  JSON.stringify({ hook_event_name: "PreToolUse", cwd: join(home, "project"), tool_name, tool_input });

test("Read of a credential file is denied with a recovery hint", (t) => {
  const home = tempDir(t);
  const r = hook(home, call(home, "Read", { file_path: join(home, ".ssh", "id_ed25519") }));

  assert.equal(r.decision, "deny");
  assert.match(r.reason ?? "", /SSH/);
  assert.match(r.reason ?? "", /Recover:/);
});

test("Read of an ordinary file is allowed silently", (t) => {
  const home = tempDir(t);
  const r = hook(home, call(home, "Read", { file_path: join(home, "project", "src", "a.ts") }));

  assert.equal(r.status, 0);
  assert.equal(r.stdout, "");
});

test("Grep and Glob pointed at credentials are denied", (t) => {
  const home = tempDir(t);

  assert.equal(hook(home, call(home, "Grep", { pattern: "x", path: join(home, ".aws") })).decision, "deny");
  assert.equal(hook(home, call(home, "Grep", { pattern: "x", glob: ".env*" })).decision, "deny");
  assert.equal(hook(home, call(home, "Glob", { pattern: "**/*.pem" })).decision, "deny");
  assert.equal(hook(home, call(home, "Glob", { pattern: "*", path: join(home, ".ssh") })).decision, "deny");
  assert.equal(hook(home, call(home, "Grep", { pattern: "TODO", path: join(home, "project") })).stdout, "");
});

test("Bash naming a credential path is denied", (t) => {
  const home = tempDir(t);

  assert.equal(hook(home, call(home, "Bash", { command: "cat ~/.netrc" })).decision, "deny");
  assert.equal(hook(home, call(home, "Bash", { command: "npm test" })).stdout, "");
});

test("tools the guard does not cover pass", (t) => {
  const home = tempDir(t);

  assert.equal(hook(home, call(home, "WebSearch", { query: "x" })).stdout, "");
});

test("fails closed: unreadable input, a wrong shape or an internal error deny", (t) => {
  const home = tempDir(t);

  for (const input of ["not json", "{}", call(home, "Read", null), call(home, "Read", { file_path: 42 }), call(home, "Bash", {})]) {
    const r = hook(home, input);

    assert.equal(r.decision, "deny", input);
    assert.match(r.reason ?? "", /Recover:/, input);
    assert.equal(r.status, 2, input);
  }
});

test("the agent's own credentials are denied", (t) => {
  const home = tempDir(t);

  assert.equal(hook(home, call(home, "Read", { file_path: join(home, ".claude", ".credentials.json") })).decision, "deny");
  assert.equal(hook(home, call(home, "Read", { file_path: join(home, ".claude.json") })).decision, "deny");
});

test("the agent's own credentials are denied where CLAUDE_CONFIG_DIR puts them", (t) => {
  const home = tempDir(t);
  const dir = join(home, "claude-work");

  for (const file of [".credentials.json", ".claude.json"]) {
    assert.equal(hook(home, call(home, "Read", { file_path: join(dir, file) }), { CLAUDE_CONFIG_DIR: dir }).decision, "deny", file);
  }

  assert.equal(
    hook(home, call(home, "Read", { file_path: join(home, ".claude", ".credentials.json") }), { CLAUDE_CONFIG_DIR: dir }).decision,
    "deny",
  );
});

test("a glob with braces is judged as each name it lists", (t) => {
  const home = tempDir(t);

  assert.equal(hook(home, call(home, "Grep", { pattern: "x", glob: "*.{pem,key}" })).decision, "deny");
  assert.equal(hook(home, call(home, "Glob", { pattern: "{.env,.env.local}" })).decision, "deny");
  assert.equal(hook(home, call(home, "Glob", { pattern: "src/**/*.{ts,js}" })).decision, undefined);
});

test("a glob with ?, a character class or a star inside a name is judged as the credential names it can match", (t) => {
  const home = tempDir(t);

  for (const glob of ["id_*", "*.pe?", "*.[pk]em", ".en?", "**/id_*"]) {
    assert.equal(hook(home, call(home, "Grep", { pattern: "x", glob })).decision, "deny", glob);
  }

  for (const glob of ["*.ts", "src/**/*.md", "test_?.js", "[A-Z]*.txt"]) {
    assert.equal(hook(home, call(home, "Grep", { pattern: "x", glob })).decision, undefined, glob);
  }
});

test("globs read as ripgrep reads them: ** as no folder too, any depth without a slash, * over a leading dot", (t) => {
  const home = tempDir(t);
  const grep = (path: string, glob: string) => hook(home, call(home, "Grep", { pattern: "x", path, glob })).decision;

  for (const glob of ["**/.aws/credentials", "**/.ssh/config", "**/.aws/*", "hosts.yml", "credentials", "config.json", "*credentials*"]) {
    assert.equal(grep(home, glob), "deny", glob);
  }

  assert.equal(grep(join(home, ".config"), "**/gh/hosts.yml"), "deny");
  assert.equal(grep(join(home, ".claude"), "*.json"), "deny");
  assert.equal(grep(join(home, "project"), "*env"), "deny");
  assert.equal(grep(join(home, "project"), "**/*rc"), "deny");
  assert.equal(hook(home, call(home, "Glob", { pattern: join(home, "**", ".aws", "credentials") })).decision, "deny");

  for (const glob of ["*.ts", "**/*.md", "*", "**/*", "src/**/*.test.ts"]) {
    assert.equal(grep(home, glob), undefined, glob);
  }
});

test("the home credentials are denied by the account's home too, when HOME points elsewhere", (t) => {
  const home = tempDir(t);
  const real = userInfo().homedir;

  assert.equal(hook(home, call(home, "Read", { file_path: join(real, ".aws", "credentials") })).decision, "deny");
});

test("the other tools that run shell commands are judged like Bash", (t) => {
  const home = tempDir(t);

  assert.equal(hook(home, call(home, "Monitor", { command: "cat ~/.netrc", description: "x" })).decision, "deny");
  assert.equal(hook(home, call(home, "PowerShell", { command: "Get-Content ~/.ssh/id_rsa" })).decision, "deny");
  assert.equal(hook(home, call(home, "Monitor", { command: "tail -f build.log", description: "x" })).decision, undefined);
  assert.equal(hook(home, call(home, "Monitor", { ws: { url: "wss://example.org" }, description: "x" })).status, 0);
});

test("a glob that names folders before a credential name is judged in those folders", (t) => {
  const home = tempDir(t);

  for (const glob of ["apps/web/.env*", "apps/*/.env", "config/*.env", "**/config/.env"]) {
    assert.equal(hook(home, call(home, "Grep", { pattern: "x", glob })).decision, "deny", glob);
  }

  assert.equal(hook(home, call(home, "Grep", { pattern: "x", glob: "apps/*/src/*.ts" })).decision, undefined);
});

test("the agent's own credentials in the account's home are denied when HOME points elsewhere", (t) => {
  const home = tempDir(t);
  const real = userInfo().homedir;

  assert.equal(hook(home, call(home, "Read", { file_path: join(real, ".claude.json") })).decision, "deny");
});

test("a glob that names a credential file outright is denied wherever it searches", (t) => {
  const home = tempDir(t);

  for (const glob of [
    ".env.production",
    "server.pem",
    "prod.key",
    "app.env",
    "**/.env.production",
    "apps/**/.env.production",
    "apps/*/.env.production",
  ]) {
    assert.equal(hook(home, call(home, "Grep", { pattern: "x", glob })).decision, "deny", glob);
  }
});

test("a search of a folder that holds credential files is denied, unless a glob narrows it", (t) => {
  const home = tempDir(t);
  const grep = (path: string, glob?: string) => hook(home, call(home, "Grep", { pattern: "x", path, ...(glob ? { glob } : {}) })).decision;

  assert.equal(grep(join(home, ".config", "gh")), "deny");
  assert.equal(grep(join(home, ".kube")), "deny");
  assert.equal(grep(join(home, ".config", "gh"), "**/*"), "deny");
  assert.equal(grep(join(home, ".config"), "*.lua"), undefined);
  assert.equal(grep(join(home, ".config", "nvim")), undefined);
  assert.equal(grep(home), undefined);
  assert.equal(grep(join(home, "project")), undefined);
});

test("a file tool that would write a task's state or an event log is denied; reading it and editing the work file are not", (t) => {
  const home = tempDir(t);
  const task = join(home, ".local", "state", "lth", "repos", "github.com", "o", "r", "tasks", "8");

  for (const [tool, input] of [
    ["Write", { file_path: join(task, "state.json"), content: "{}" }],
    ["Edit", { file_path: join(task, "events.jsonl"), old_string: "a", new_string: "b" }],
    ["MultiEdit", { file_path: join(task, "state.json"), edits: [] }],
  ] as const) {
    const r = hook(home, call(home, tool, input));

    assert.equal(r.decision, "deny", tool);
    assert.match(r.reason ?? "", /Only lth writes a task's state.*lth work move/);
  }

  assert.equal(hook(home, call(home, "Read", { file_path: join(task, "state.json") })).decision, undefined);
  assert.equal(hook(home, call(home, "Edit", { file_path: join(task, "work.md"), old_string: "a", new_string: "b" })).decision, undefined);
});
