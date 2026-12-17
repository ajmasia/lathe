import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { installRuntime, latheRoot, recordRuntime, removeRuntimes, runtimeNote } from "../src/runtime.ts";
import { useHome, withEnv } from "./harness.ts";
import { lth, makeRepo, tempDir } from "./helpers.ts";

type T = Parameters<typeof tempDir>[0];

/** A clone of this lathe checkout to break at will, with its dependencies, and a home of the test's own. */
function checkout(t: T) {
  const { home, env } = useHome(t);
  const root = join(tempDir(t), "lathe");
  const git = (...args: string[]) => spawnSync("git", ["-C", root, ...args], { env, encoding: "utf8" });

  const cloned = spawnSync("git", ["clone", "-q", "--no-hardlinks", latheRoot, root], { env, encoding: "utf8" });

  assert.equal(cloned.status, 0, cloned.stderr);
  symlinkSync(join(latheRoot, "node_modules"), join(root, "node_modules"));

  /** Runs a hook command as the agent does, with a Read of `file` on stdin: the exit code and what it answered. */
  const runHook = (command: string, file: string) => {
    const input = JSON.stringify({ hook_event_name: "PreToolUse", cwd: home, tool_name: "Read", tool_input: { file_path: file } });
    const r = spawnSync("sh", ["-c", command], { input, env, encoding: "utf8" });
    let decision: string | undefined;

    try {
      decision = JSON.parse(r.stdout).hookSpecificOutput?.permissionDecision;
    } catch {
      decision = undefined;
    }

    return { code: r.status, decision };
  };

  const head = () => git("rev-parse", "HEAD").stdout.trim();

  return { home, env, root, git, runHook, head };
}

const hookCommand = (bin: string) => `'${process.execPath}' '${bin}' hook pre-tool`;

test("the hook runs a copy of the checkout's committed HEAD that a broken checkout does not touch", (t) => {
  const c = checkout(t);
  const runtime = withEnv(c.env, () => installRuntime(c.root));

  assert.equal(runtime.commit, c.head());
  assert.ok(!runtime.bin.startsWith(c.root), "outside the checkout");
  assert.ok(existsSync(join(runtime.dir, "node_modules", "yaml")), "with its runtime dependency");

  writeFileSync(join(c.root, "src", "vault.ts"), "const found = 1;\nconst found = 2;\n");

  assert.notEqual(c.runHook(hookCommand(join(c.root, "bin", "lth.js")), join(c.home, "notes.md")).code, 0, "the checkout is broken");

  const secret = c.runHook(hookCommand(runtime.bin), join(c.home, ".ssh", "id_ed25519"));
  const plain = c.runHook(hookCommand(runtime.bin), join(c.home, "notes.md"));

  assert.equal(secret.decision, "deny");
  assert.equal(plain.code, 0);
  assert.notEqual(plain.decision, "deny");
});

test("uncommitted edits never reach the copy: a dirty checkout is said, and its HEAD is installed", (t) => {
  const c = checkout(t);

  writeFileSync(join(c.root, "src", "vault.ts"), "// an edit not committed\n");

  const runtime = withEnv(c.env, () => installRuntime(c.root));

  assert.equal(runtime.dirty, true);
  assert.equal(runtime.commit, c.head());
  assert.notEqual(readFileSync(join(runtime.dir, "src", "vault.ts"), "utf8"), "// an edit not committed\n");
});

test("an installed copy that cannot load still blocks: the hook fails closed", (t) => {
  const c = checkout(t);
  const runtime = withEnv(c.env, () => installRuntime(c.root));

  writeFileSync(join(runtime.dir, "src", "hook.ts"), "this is not TypeScript (\n");

  const r = c.runHook(hookCommand(runtime.bin), join(c.home, "notes.md"));

  assert.notEqual(r.code, 0);
  assert.notEqual(r.decision, "allow");
});

test("doctor's note says the commit the hook runs, and to install again when the checkout's HEAD differs", (t) => {
  const c = checkout(t);

  withEnv(c.env, () => {
    assert.equal(runtimeNote(c.root).ok, false, "nothing installed yet");

    recordRuntime(installRuntime(c.root));
    assert.equal(runtimeNote(c.root).ok, true);
    assert.match(runtimeNote(c.root).detail, new RegExp(c.head().slice(0, 7)));
  });

  c.git("-c", "user.name=T", "-c", "user.email=t@example.invalid", "commit", "-q", "--allow-empty", "-m", "later");

  const later = withEnv(c.env, () => runtimeNote(c.root));

  assert.equal(later.ok, false);
  assert.match(later.detail, /lth install/);
});

test("the current copy and the one before it are kept, older ones removed; uninstall removes them all", (t) => {
  const c = checkout(t);
  const commit = () => c.git("-c", "user.name=T", "-c", "user.email=t@example.invalid", "commit", "-q", "--allow-empty", "-m", "next");
  const runtimes = join(c.home, ".local", "share", "lth", "runtime");
  const copies = () => (existsSync(runtimes) ? readdirSync(runtimes, { withFileTypes: true }).filter((e) => e.isDirectory()) : []);

  withEnv(c.env, () => {
    const first = installRuntime(c.root);

    recordRuntime(first);
    commit();
    recordRuntime(installRuntime(c.root));
    commit();

    const third = installRuntime(c.root);

    recordRuntime(third);
    assert.deepEqual(
      copies()
        .map((e) => e.name)
        .sort(),
      [third.previous!, third.commit].sort(),
    );
    assert.ok(!existsSync(first.dir));

    removeRuntimes();
    assert.equal(copies().length, 0);
    assert.ok(!existsSync(runtimes));
  });
});

test("lth install points the hook at the copy and says which commit it runs", (t) => {
  const { home, env } = useHome(t);
  const repo = makeRepo(tempDir(t), env, "git@github.com:owner/repo.git");
  const r = lth(repo, env, "install");

  assert.equal(r.code, 0);

  const hook = r.json.data.hook;
  const settings = JSON.parse(readFileSync(join(home, ".claude", "settings.json"), "utf8"));
  const command: string = settings.hooks.PreToolUse.at(-1).hooks[0].command;

  assert.match(hook.commit, /^[0-9a-f]{40}$/);
  assert.ok(command.includes(join(home, ".local", "share", "lth", "runtime", hook.commit, "bin", "lth.js")));
  assert.ok(!command.includes(latheRoot));
});
