/**
 * `lth version` and `lth update` (#219, ADR 0031): which lathe runs, and moving the installer's clone to another
 * release, through a preview the user approves. Nothing updates by itself.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { git } from "./git.ts";
import { LthError } from "./output.ts";
import { sourceDir } from "./paths.ts";
import { quoted } from "./publish.ts";
import { installedRecord, latheRoot, samePath } from "./runtime.ts";

const RELEASE = /^v(\d+)\.(\d+)\.(\d+)$/;

/** The release tags among `tags`, highest first. */
export function releases(tags: string[]): string[] {
  const parts = (tag: string): [number, number, number] => {
    const [, a = "0", b = "0", c = "0"] = RELEASE.exec(tag) ?? [];

    return [Number(a), Number(b), Number(c)];
  };

  return tags
    .filter((tag) => RELEASE.test(tag))
    .sort((a, b) => {
      const [x, y] = [parts(a), parts(b)];

      return y[0] - x[0] || y[1] - x[1] || y[2] - x[2];
    });
}

/** -1, 0 or 1 as release `a` is lower than, equal to or higher than `b`. */
const compare = (a: string, b: string) => (a === b ? 0 : releases([a, b])[0] === a ? 1 : -1);

/**
 * The sections of `changelog` a move from `from` to `to` crosses: going up, the versions above `from` up to `to`
 * (Unreleased too when `to` is main); going down, the versions above `to` up to `from`, which the move takes away.
 * `from` and `to` are release tags, or undefined for main.
 */
export function changesBetween(changelog: string, from: string | undefined, to: string | undefined): string {
  const sections = changelog.split(/^(?=## \[)/m).filter((s) => s.startsWith("## ["));
  const [low, high] = from === undefined || (to !== undefined && compare(to, from) < 0) ? [to, from] : [from, to];

  const kept = sections.filter((section) => {
    const name = /^## \[([^\]]+)\]/.exec(section)?.[1] ?? "";

    if (name === "Unreleased") return high === undefined && /\n\s*[-*] /.test(section);

    const tag = `v${name}`;

    if (!RELEASE.test(tag)) return false;

    return (low === undefined || compare(tag, low) > 0) && (high === undefined || compare(tag, high) <= 0);
  });

  return kept.map((s) => s.trimEnd()).join("\n\n");
}

/** The release tag `ref` sits on in `clone`, if any. */
function tagAt(clone: string, ref: string): string | undefined {
  const tags = git(clone, "tag", "--points-at", ref);

  return tags.ok ? releases(tags.out.split("\n").filter(Boolean))[0] : undefined;
}

/** `lth version`: the version that runs, its commit and folder, and the checkout or clone it was installed from. */
export function version(root: string = latheRoot): Record<string, unknown> {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version?: string };
  const record = installedRecord();
  const checkout = existsSync(join(root, ".git"));
  const commit = checkout ? git(root, "rev-parse", "HEAD").out : record.current;
  const from = checkout ? root : record.from;
  const release = from && existsSync(join(from, ".git")) ? tagAt(from, "HEAD") : undefined;

  return {
    version: pkg.version ?? "unknown",
    ...(release ? { release } : {}),
    ...(commit ? { commit } : {}),
    runs: root,
    ...(checkout ? { checkout: true } : {}),
    installed: record.current
      ? { commit: record.current, from: record.from, ...(record.installer ? { by: "installer" } : {}) }
      : "not installed: run lth install",
  };
}

export interface UpdateOptions {
  to?: string;
  approve?: string;
  /** Installs the clone once it is on its new version; `lth update` runs the clone's own `npm ci` and `lth install`. */
  installs?: (clone: string) => { ok: boolean; detail: string };
}

/** Runs `npm ci`, then the clone's own `lth install`, as the installer does: the new code installs itself. */
function installClone(clone: string): { ok: boolean; detail: string } {
  const env = { ...process.env, LTH_INSTALLER: "1" };
  const npm = spawnSync("npm", ["ci", "--no-audit", "--no-fund"], { cwd: clone, env, encoding: "utf8" });

  if (npm.status !== 0)
    return { ok: false, detail: `npm ci failed: ${(npm.stderr || npm.error?.message || "").trim().split("\n").slice(-3).join(" ")}` };

  const install = spawnSync(process.execPath, [join(clone, "bin", "lth.js"), "install"], { cwd: clone, env, encoding: "utf8" });

  if (install.status !== 0) return { ok: false, detail: `lth install failed: ${(install.stdout || install.stderr).trim()}` };

  return { ok: true, detail: install.stdout.trim() };
}

/** The bound of a preview: the clone, what it is on and where it would move. */
const bound = (clone: string, from: string, to: string) =>
  createHash("sha256").update(`update\0${clone}\0${from}\0${to}`, "utf8").digest("hex");

/**
 * `lth update`: moves the installer's clone to the highest release, or `to`, then installs it. The first call previews
 * the move with the changelog in between (exit 3); only the approved hash applies it.
 */
export function update(options: UpdateOptions = {}): Record<string, unknown> {
  const record = installedRecord();
  const clone = sourceDir();

  if (!record.from || !record.current)
    throw new LthError("lathe is not installed", "install it with scripts/install.sh in a clone, as README.md says");

  if (!samePath(record.from, clone) || !existsSync(join(clone, ".git")))
    throw new LthError(
      `lathe was installed from the development checkout ${record.from}, not the installer's clone`,
      `pull there, then run node ${quoted(join(record.from, "bin", "lth.js"))} install`,
    );

  if (git(clone, "status", "--porcelain").out !== "")
    throw new LthError(`the clone ${clone} has local changes`, `commit or discard them in ${clone}, then run lth update again`);

  const head = git(clone, "rev-parse", "HEAD").out;
  const current = tagAt(clone, "HEAD");
  const branch = git(clone, "symbolic-ref", "--short", "-q", "HEAD").out;

  if (!current && branch !== "main")
    throw new LthError(
      `the clone ${clone} is on neither a release tag nor main`,
      `check out a release in ${clone} (git checkout v<version>), then run lth update again`,
    );

  const fetched = git(clone, "fetch", "--tags", "--force", "origin", "+refs/heads/main:refs/remotes/origin/main");

  if (!fetched.ok)
    throw new LthError(
      `could not fetch from the clone's origin: ${fetched.err}`,
      "check the network and your git access, then run lth update again",
    );

  const tags = releases(git(clone, "tag", "--list", "v*").out.split("\n").filter(Boolean));

  if (options.to !== undefined && !tags.includes(options.to))
    throw new LthError(
      `${options.to} is not a release of lathe`,
      tags.length > 0 ? `the releases are ${tags.join(", ")}` : "there is no release yet",
    );

  const target = options.to ?? tags[0];
  const targetRef = target ?? "origin/main";
  const targetCommit = git(clone, "rev-parse", `${targetRef}^{commit}`).out;
  const fromName = current ?? `main at ${head.slice(0, 7)}`;
  const toName = target ?? `main at ${targetCommit.slice(0, 7)}`;

  if (targetCommit === head) return { updated: false, version: fromName, detail: `already at ${fromName}` };

  // Following main, a clone already past origin's has nothing to move to.
  if (!target && git(clone, "merge-base", "--is-ancestor", targetCommit, head).ok)
    return { updated: false, version: fromName, detail: `already at ${fromName}, which has origin's main` };

  const direction = current && target && compare(target, current) < 0 ? "down" : "up";
  // The higher of the two names every version in between.
  const changelog = git(clone, "show", `${direction === "down" ? "HEAD" : targetRef}:CHANGELOG.md`);
  const changes = changelog.ok ? changesBetween(changelog.out, current, target) : "";
  const hash = bound(clone, head, targetCommit);
  const preview = {
    from: fromName,
    to: toName,
    direction,
    ...(target ? {} : { noRelease: "there is no release yet: this moves to main" }),
    changes: changes || "no entries in CHANGELOG.md between the two",
    hash,
  };

  if (options.approve !== hash)
    throw new LthError(
      options.approve === undefined
        ? "preview: show the user this move and its changes"
        : "the approved hash is not this move's: show the user this preview",
      `after their OK, run lth update${options.to ? ` --to ${options.to}` : ""} --approve ${hash}`,
      3,
      preview,
    );

  const moved = target
    ? git(clone, "checkout", "--quiet", "--detach", target)
    : git(clone, "checkout", "--quiet", "-B", "main", "origin/main");

  if (!moved.ok) throw new LthError(`could not check out ${toName} in ${clone}: ${moved.err}`, `check ${clone}, then run lth update again`);

  const installed = (options.installs ?? installClone)(clone);

  if (!installed.ok)
    throw new LthError(
      `${clone} is on ${toName}, but installing it failed: ${installed.detail}`,
      `fix it, then run ${join(clone, "scripts", "install.sh")}; lathe still runs ${fromName}`,
    );

  return { updated: true, from: fromName, to: toName, direction, changes: preview.changes };
}
