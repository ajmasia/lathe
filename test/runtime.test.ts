import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { claude } from "../src/agent/claude.ts";
import { install, installRuntime, latheRoot, recordRuntime, removeRuntimes, runtimeNote, uninstall } from "../src/runtime.ts";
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
  const runtime = withEnv(c.env, () => installRuntime(claude, c.root));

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

  const runtime = withEnv(c.env, () => installRuntime(claude, c.root));

  assert.equal(runtime.dirty, true);
  assert.equal(runtime.commit, c.head());
  assert.notEqual(readFileSync(join(runtime.dir, "src", "vault.ts"), "utf8"), "// an edit not committed\n");
});

test("an installed copy that cannot load still blocks: the hook fails closed", (t) => {
  const c = checkout(t);
  const runtime = withEnv(c.env, () => installRuntime(claude, c.root));

  writeFileSync(join(runtime.dir, "src", "hook.ts"), "this is not TypeScript (\n");

  const r = c.runHook(hookCommand(runtime.bin), join(c.home, "notes.md"));

  assert.notEqual(r.code, 0);
  assert.notEqual(r.decision, "allow");
});

test("doctor's note says the commit the hook runs, and to install again when the checkout's HEAD differs", (t) => {
  const c = checkout(t);

  withEnv(c.env, () => {
    assert.equal(runtimeNote(c.root).ok, false, "nothing installed yet");

    recordRuntime(installRuntime(claude, c.root));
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
    const first = installRuntime(claude, c.root);

    recordRuntime(first);
    commit();
    recordRuntime(installRuntime(claude, c.root));
    commit();

    const third = installRuntime(claude, c.root);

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

test("review 1: a committed HEAD that does not load is refused before the hook points at it, and the copy in use stays", (t) => {
  const c = checkout(t);
  const commit = (msg: string) => c.git("-c", "user.name=T", "-c", "user.email=t@example.invalid", "commit", "-qam", msg);

  withEnv(c.env, () => {
    const good = installRuntime(claude, c.root);

    recordRuntime(good);
    writeFileSync(join(c.root, "src", "vault.ts"), "const found = 1;\nconst found = 2;\n");
    commit("broken");

    assert.throws(() => installRuntime(claude, c.root), /does not load/);
    assert.ok(!existsSync(join(c.home, ".local", "share", "lth", "runtime", c.head())), "no broken copy left");
    assert.equal(runtimeNote(c.root).detail.includes(good.commit.slice(0, 7)), true, "the good copy is still the one in use");
  });
});

test("review 1: a dependency at another version than HEAD declares is refused, and one's own dependencies are copied too", (t) => {
  const c = checkout(t);
  const modules = join(c.root, "node_modules");
  const pkgFile = join(c.root, "package.json");
  const pkg = JSON.parse(readFileSync(pkgFile, "utf8"));

  const write = (name: string, version: string, deps: Record<string, string> = {}) => {
    mkdirSync(join(modules, name), { recursive: true });
    writeFileSync(join(modules, name, "package.json"), JSON.stringify({ name, version, dependencies: deps }));
  };

  rmSync(modules);
  mkdirSync(modules);
  symlinkSync(join(latheRoot, "node_modules", "yaml"), join(modules, "yaml"));
  write("a", "1.0.0", { b: "^2.0.0" });
  write("b", "2.1.0");
  writeFileSync(pkgFile, JSON.stringify({ ...pkg, dependencies: { ...pkg.dependencies, a: "1.0.0" } }));
  c.git("-c", "user.name=T", "-c", "user.email=t@example.invalid", "commit", "-qam", "a dependency with its own");

  const runtime = withEnv(c.env, () => installRuntime(claude, c.root));

  assert.ok(existsSync(join(runtime.dir, "node_modules", "b", "package.json")), "a's own dependency");

  writeFileSync(pkgFile, JSON.stringify({ ...pkg, dependencies: { ...pkg.dependencies, a: "1.1.0" } }));
  c.git("-c", "user.name=T", "-c", "user.email=t@example.invalid", "commit", "-qam", "a bumped, not installed");

  assert.throws(() => withEnv(c.env, () => installRuntime(claude, c.root)), /HEAD declares 1\.1\.0/);
});

test("review 1: pruning leaves another install's scratch folder alone", (t) => {
  const c = checkout(t);

  withEnv(c.env, () => {
    const runtime = installRuntime(claude, c.root);
    const scratch = join(c.home, ".local", "share", "lth", "runtime", `${"a".repeat(40)}.part-999`);

    mkdirSync(scratch);
    recordRuntime(runtime);
    assert.ok(existsSync(scratch));
  });
});

test("review 3: one install at a time: a second one is refused while the first holds the lock, and a lock left by a process that ended is taken", (t) => {
  const { home, env } = useHome(t);
  const runtimes = join(home, ".local", "share", "lth", "runtime");
  const lock = join(runtimes, ".install.lock");
  const settings = join(home, ".claude", "settings.json");

  const hold = (pid: number) => {
    mkdirSync(lock, { recursive: true });
    writeFileSync(join(lock, "pid"), String(pid));
  };

  hold(process.pid);
  assert.throws(() => withEnv(env, () => install(claude)), /another lth install is running/);
  assert.ok(!existsSync(settings), "the settings were not touched");

  const ended = spawnSync(process.execPath, ["-e", ""]).pid!;

  hold(ended);
  assert.equal(withEnv(env, () => install(claude)).changed, true);
  assert.ok(!existsSync(lock), "released once done");
});

test("review 4: a lock left by a process that ended is not taken while another install is taking it over", (t) => {
  const { home, env } = useHome(t);
  const lock = join(home, ".local", "share", "lth", "runtime", ".install.lock");

  mkdirSync(lock, { recursive: true });
  writeFileSync(join(lock, "pid"), String(spawnSync(process.execPath, ["-e", ""]).pid));
  mkdirSync(`${lock}.takeover`);

  assert.throws(() => withEnv(env, () => install(claude)), /another lth install is running/);
  assert.ok(!existsSync(join(home, ".claude", "settings.json")), "the settings were not touched");
});

test("review 5: removing the copies leaves the install lock in place, and uninstall leaves no copy and no lock", (t) => {
  const { home, env } = useHome(t);
  const runtimes = join(home, ".local", "share", "lth", "runtime");
  const lock = join(runtimes, ".install.lock");

  withEnv(env, () => {
    install(claude);
    mkdirSync(lock);
    writeFileSync(join(lock, "pid"), String(process.pid));
    removeRuntimes();
    assert.ok(existsSync(lock), "another install's lock is not removed with the copies");
    rmSync(lock, { recursive: true });

    install(claude);
    uninstall(claude);
  });

  assert.deepEqual(existsSync(runtimes) ? readdirSync(runtimes) : [], [], "no copy and no lock left");
});
