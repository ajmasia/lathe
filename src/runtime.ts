/**
 * The stable copy of lathe the read hook and the installed `lth` run (#111, ADR 0030): `lth install` copies the checkout's committed HEAD outside any
 * repo, so a change in the checkout reaches the hook only when it is installed again. A checkout whose code does not
 * load then no longer blocks every agent session; the hook still fails closed on its own copy (ADR 0003).
 */
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { AgentAdapter, InstallReport } from "./agent/adapter.ts";
import { compactWindow } from "./compact.ts";
import { git } from "./git.ts";
import { installLauncher, uninstallLauncher, type LauncherReport } from "./launcher.ts";
import { LthError } from "./output.ts";
import { runtimesDir, sourceDir } from "./paths.ts";
import { quoted } from "./publish.ts";

/** The lathe checkout this code runs from. */
export const latheRoot = join(import.meta.dirname, "..");

/** What the copy holds: what `bin/lth.js` needs to run, `lth uninstall` included (it reads the skills). */
const PARTS = ["bin", "src", "skills", "package.json"];

export interface Runtime {
  /** The copy's folder, named by its commit. */
  dir: string;
  /** The entry point the hook runs. */
  bin: string;
  commit: string;
  /** The checkout it was copied from. */
  from: string;
  /** The checkout had changes not committed: they are not in the copy. */
  dirty: boolean;
  /** The copy installed before this one, kept to go back to. */
  previous?: string;
}

const recordFile = () => join(runtimesDir(), "installed.json");

export interface RuntimeRecord {
  current?: string;
  previous?: string;
  from?: string;
  /** The copy came from the installer's clone (`scripts/install.sh` or `lth update`): uninstall removes that clone. */
  installer?: boolean;
}

/** Whether `a` and `b` are the same folder, links resolved. */
export function samePath(a: string, b: string): boolean {
  const real = (p: string) => {
    try {
      return realpathSync(p);
    } catch {
      return p;
    }
  };

  return real(a) === real(b);
}

/** Whether `path` is the installer's clone: that very folder, not a link to another one (a checkout of the user's). */
export function ownClone(path: string | undefined): boolean {
  const clone = sourceDir();

  try {
    const stat = lstatSync(clone);

    return path !== undefined && stat.isDirectory() && !stat.isSymbolicLink() && samePath(path, clone);
  } catch {
    return false;
  }
}

/** Commits in `clone`'s HEAD that no remote branch or tag holds: a move would lose them. */
export function localCommits(clone: string): string[] {
  const r = git(clone, "rev-list", "HEAD", "--not", "--remotes", "--tags");

  return r.ok ? r.out.split("\n").filter(Boolean) : [];
}

/**
 * Why removing `clone` would lose the user's work, or undefined when nothing would be lost: changes or untracked
 * files, a stash, or commits on any branch or HEAD that no remote branch or tag holds. A check git cannot answer
 * counts as work: the clone is kept.
 */
export function workIn(clone: string): string | undefined {
  const status = git(clone, "status", "--porcelain");
  const commits = git(clone, "rev-list", "HEAD", "--branches", "--not", "--remotes", "--tags");
  const stash = git(clone, "rev-parse", "--verify", "--quiet", "refs/stash");

  if (!status.ok || !commits.ok) return "git could not check it";

  if (status.out !== "") return "it has changes";

  if (commits.out !== "") return "it has commits origin does not have";

  if (stash.ok) return "it has a stash";

  return undefined;
}

/** What `lth install` recorded last: the copy that runs, the one before and the checkout it came from. */
export const installedRecord = (): RuntimeRecord => readRecord();

function readRecord(): RuntimeRecord {
  try {
    return JSON.parse(readFileSync(recordFile(), "utf8")) as RuntimeRecord;
  } catch {
    return {};
  }
}

/** Whether `root` is a checkout itself: a copy may sit inside another repo, such as a home kept in git. */
const isCheckout = (root: string) => existsSync(join(root, ".git"));

/** How to install again when this lathe is the copy: from the checkout it came from, by its own entry point. */
function installHint(): string {
  const { from } = readRecord();

  return from && isCheckout(from)
    ? `run node ${quoted(join(from, "bin", "lth.js"))} install`
    : "run node bin/lth.js install in a lathe checkout";
}

/** A package's declared dependencies, from its package.json. */
const dependenciesOf = (folder: string): Record<string, string> =>
  (JSON.parse(readFileSync(join(folder, "package.json"), "utf8")) as { dependencies?: Record<string, string> }).dependencies ?? {};

/**
 * Copies the runtime dependencies the copied HEAD declares from the checkout's node_modules, with their own (hoisted
 * there by npm). One pinned at another version than installed is refused: the copy would run code HEAD did not test.
 */
function copyDependencies(root: string, scratch: string): void {
  const declared = dependenciesOf(scratch);
  const queue = Object.keys(declared);
  const seen = new Set<string>();

  for (const name of queue) {
    if (seen.has(name)) continue;

    seen.add(name);

    const from = join(root, "node_modules", name);

    if (!existsSync(join(from, "package.json")))
      throw new LthError(`${name} is not installed in ${root}`, `run npm ci in ${root}, then lth install again`);

    const version = (JSON.parse(readFileSync(join(from, "package.json"), "utf8")) as { version?: string }).version;
    const wanted = declared[name];

    if (wanted && /^\d+\.\d+\.\d+$/.test(wanted) && version !== wanted)
      throw new LthError(
        `${name} ${version} is installed in ${root}, but HEAD declares ${wanted}`,
        `run npm ci in ${root}, then lth install again`,
      );

    cpSync(from, join(scratch, "node_modules", name), { recursive: true, dereference: true });

    // A dependency of its own nested under it came with it; one npm hoisted is copied from the top.
    for (const own of Object.keys(dependenciesOf(from))) if (!existsSync(join(from, "node_modules", own))) queue.push(own);
  }
}

/** Runs the copy's hook on a harmless call: a copy that does not load is never what the hook runs. */
function loads(adapter: AgentAdapter, dir: string): void {
  const input = adapter.hookProbe(dir, join(dir, "package.json"));
  const r = spawnSync(process.execPath, [join(dir, "bin", "lth.js"), "hook", "pre-tool"], { input, encoding: "utf8", timeout: 10_000 });

  if (r.status !== 0) {
    const why = (r.stderr || r.stdout || r.error?.message || "").trim().split("\n").slice(0, 3).join(" ");

    throw new LthError(
      `this checkout's last commit does not load, so the hook would block every call: ${why}`,
      "fix it and commit, then run lth install again; the hook keeps the copy it runs now",
    );
  }
}

/** Copies the committed HEAD of the checkout at `root`, with its runtime dependencies; a copy already there is kept. */
export function installRuntime(adapter: AgentAdapter, root: string = latheRoot): Runtime {
  if (!isCheckout(root)) throw new LthError(`${root} is lathe's installed copy, not a checkout to install from`, installHint());

  const head = git(root, "rev-parse", "HEAD");

  if (!head.ok) throw new LthError(`${root} is not a git checkout: ${head.out}`, "run lth install from a lathe checkout");

  const commit = head.out;
  const dirty = git(root, "status", "--porcelain").out !== "";
  const dir = join(runtimesDir(), commit);
  const record = readRecord();
  const previous = record.current && record.current !== commit ? record.current : record.previous;

  if (!existsSync(dir)) {
    const scratch = `${dir}.part-${process.pid}`;

    rmSync(scratch, { recursive: true, force: true });
    mkdirSync(scratch, { recursive: true, mode: 0o700 });

    try {
      const archive = spawnSync("git", ["-C", root, "archive", "--format=tar", commit, ...PARTS], { maxBuffer: 256 * 1024 * 1024 });

      if (archive.status !== 0) throw new LthError(`git archive failed: ${String(archive.stderr).trim()}`, "this is a bug in lth");

      const tar = spawnSync("tar", ["-x", "-C", scratch], { input: archive.stdout });

      if (tar.status !== 0)
        throw new LthError(`tar failed: ${String(tar.stderr).trim()}`, "check that tar is installed, then run lth install again");

      copyDependencies(root, scratch);
      loads(adapter, scratch);

      try {
        renameSync(scratch, dir);
      } catch (e) {
        // Another install of the same commit put its copy in place first: that one is used.
        if (!existsSync(join(dir, "bin", "lth.js"))) throw e;
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }

  return { dir, bin: join(dir, "bin", "lth.js"), commit, from: root, dirty, ...(previous && previous !== commit ? { previous } : {}) };
}

/** Records `runtime` as the copy the hook runs, once the hook points at it, and removes copies older than the one before. */
export function recordRuntime(runtime: Runtime): void {
  const keep = new Set([runtime.commit, ...(runtime.previous ? [runtime.previous] : [])]);
  const before = readRecord();
  // The installer's clone, installed by the installer or update, or again from it after them.
  const installer =
    ownClone(runtime.from) && (process.env.LTH_INSTALLER === "1" || (before.installer === true && before.from === runtime.from));
  const record: RuntimeRecord = {
    current: runtime.commit,
    from: runtime.from,
    ...(runtime.previous ? { previous: runtime.previous } : {}),
    ...(installer ? { installer: true } : {}),
  };

  writeFileSync(recordFile(), JSON.stringify(record) + "\n", { mode: 0o600 });

  for (const entry of readdirSync(runtimesDir(), { withFileTypes: true })) {
    // Only copies, named by their commit: another install's scratch folder is left to it.
    if (entry.isDirectory() && /^[0-9a-f]{40,64}$/.test(entry.name) && !keep.has(entry.name))
      rmSync(join(runtimesDir(), entry.name), { recursive: true, force: true });
  }
}

/** The install lock and its takeover guard: never removed with the copies, only by whoever holds them. */
const isLock = (name: string) => name.startsWith(".install.lock");

/** Removes every copy and the record of them, and their folder once nothing else is in it. */
export function removeRuntimes(): void {
  if (!existsSync(runtimesDir())) return;

  for (const entry of readdirSync(runtimesDir())) if (!isLock(entry)) rmSync(join(runtimesDir(), entry), { recursive: true, force: true });

  if (readdirSync(runtimesDir()).length === 0) rmSync(runtimesDir(), { recursive: true, force: true });
}

/**
 * For lth doctor: the commit the hook runs, and whether the checkout at `root` has moved on from it. Run from the copy
 * itself, the checkout is the one it was installed from.
 */
export function runtimeNote(root: string = latheRoot): { name: string; ok: boolean; detail: string } {
  const name = "hook copy";
  const { current, from } = readRecord();

  if (!current || !existsSync(join(runtimesDir(), current))) {
    return { name, ok: false, detail: "the read hook runs no stable copy of lathe: run lth install" };
  }

  const checkout = isCheckout(root) ? root : from;
  const head = checkout && isCheckout(checkout) ? git(checkout, "rev-parse", "HEAD") : undefined;

  if (checkout && head?.ok && head.out !== current) {
    return {
      name,
      ok: false,
      detail: `the read hook runs lathe at ${current.slice(0, 7)}, the checkout ${checkout} is at ${head.out.slice(0, 7)}: ${isCheckout(root) ? "run lth install from it" : installHint()} to update it`,
    };
  }

  return { name, ok: true, detail: `the read hook runs lathe at ${current.slice(0, 7)}` };
}

/** Whether the process `pid` still runs: one that ended cannot hold the lock. */
function running(pid: number): boolean {
  try {
    process.kill(pid, 0);

    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** A lock folder older than this with no process in it, or a takeover guard this old, was left by a crash. */
const LEFT = 10_000;

const age = (path: string) => Date.now() - statSync(path).mtimeMs;

/** Whether the lock at `lock` was left by a process that ended (or, with no process yet, long ago). */
function abandoned(lock: string): boolean {
  try {
    const pidFile = join(lock, "pid");
    const pid = existsSync(pidFile) ? Number(readFileSync(pidFile, "utf8").trim()) : 0;

    // A lock with no process yet may be one just taken: it is left only once it is old.
    return pid > 0 ? !running(pid) : age(lock) > LEFT;
  } catch {
    // Gone meanwhile: nothing to take over.
    return false;
  }
}

/**
 * Removes an abandoned lock under a takeover guard of its own, checking again under it: two installs that both found
 * it abandoned cannot both remove it, nor one remove the lock the other has just taken. Whether it took it over.
 */
function takeOver(lock: string): boolean {
  const guard = `${lock}.takeover`;

  try {
    if (existsSync(guard) && age(guard) > LEFT) rmSync(guard, { recursive: true, force: true });

    mkdirSync(guard);
  } catch {
    return false;
  }

  try {
    if (!abandoned(lock)) return false;

    rmSync(lock, { recursive: true, force: true });

    return true;
  } finally {
    rmSync(guard, { recursive: true, force: true });
  }
}

/** Whether the lock at `lock` holds this process. */
function ownLock(lock: string): boolean {
  try {
    return readFileSync(join(lock, "pid"), "utf8").trim() === String(process.pid);
  } catch {
    return false;
  }
}

/**
 * Runs `fn` as the only install or uninstall on the machine: two at once could each prune the copy the other's settings
 * point at, leaving a hook that cannot start. A lock left by a process that ended is taken over.
 */
function alone<R>(fn: () => R): R {
  const lock = join(runtimesDir(), ".install.lock");

  mkdirSync(runtimesDir(), { recursive: true });

  for (let attempt = 0; ; attempt++) {
    try {
      mkdirSync(lock);
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;

      if (attempt === 0 && abandoned(lock) && takeOver(lock)) continue;

      throw new LthError("another lth install is running", "wait for it to finish, then run lth install again");
    }
  }

  writeFileSync(join(lock, "pid"), String(process.pid), { mode: 0o600 });

  try {
    return fn();
  } finally {
    // Only this process's own lock: one taken over meanwhile is another install's.
    if (ownLock(lock)) rmSync(lock, { recursive: true, force: true });
  }
}

/** `lth install`: the stable copy, the agent's integration pointing its hook at it, the launcher, then the copy recorded. */
export function install(
  adapter: AgentAdapter,
): InstallReport & { hook: { commit: string; runs: string; warning?: string }; launcher: LauncherReport } {
  return alone(() => {
    const runtime = installRuntime(adapter);
    const report = adapter.install({ hookBin: runtime.bin, compactWindow: compactWindow() });

    const launcher = installLauncher(runtime.bin);

    recordRuntime(runtime);

    const dirty = runtime.dirty
      ? { warning: "this checkout has changes not committed: the hook and the installed lth run its last commit without them" }
      : {};

    return {
      ...report,
      changed: report.changed || launcher.changed,
      hook: { commit: runtime.commit, runs: runtime.bin, ...dirty },
      launcher,
    };
  });
}

/** `lth uninstall`: the agent's integration, the launcher, then every copy. */
export function uninstall(adapter: AgentAdapter): InstallReport & { launcher: LauncherReport; source?: string; warning?: string } {
  return alone(() => {
    const record = readRecord();
    const report = adapter.uninstall();
    const launcher = uninstallLauncher();

    removeRuntimes();

    // Only the clone the installer made, never a checkout of the user's, nor one with work of its own in it.
    const clone = record.installer === true && ownClone(record.from) ? sourceDir() : undefined;
    const work = clone && workIn(clone);

    if (clone && !work) rmSync(clone, { recursive: true, force: true });

    return {
      ...report,
      changed: report.changed || launcher.changed || (clone !== undefined && !work),
      launcher,
      ...(clone && !work ? { source: clone } : {}),
      ...(clone && work ? { warning: `the clone ${clone} is kept: ${work}` } : {}),
    };
  });
}
