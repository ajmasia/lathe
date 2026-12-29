import { accessSync, constants, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { LthError } from "./output.ts";

/** An XDG variable's value, ignored when relative as the XDG spec says: it would resolve inside the repo. */
function xdg(value: string | undefined): string | undefined {
  return value && isAbsolute(value) ? value : undefined;
}

/** An environment for another program without its relative XDG directories: it would write there inside the repo. */
export function withoutRelativeXdg(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([k, v]) => !/^XDG_\w+_HOME$/.test(k) || (v !== undefined && isAbsolute(v))));
}

/** The user's home, refused when empty or relative: it would resolve inside the repo. */
function home(env: NodeJS.ProcessEnv): string {
  const value = env.HOME ?? homedir();

  if (!value || !isAbsolute(value)) {
    throw new LthError(
      `HOME is ${value ? `relative (${value})` : "empty"}`,
      "set HOME to your absolute home directory, then run lth again",
    );
  }

  return value;
}

/** XDG base directories, with their defaults. */
export function configHome(env: NodeJS.ProcessEnv = process.env): string {
  return xdg(env.XDG_CONFIG_HOME) ?? join(home(env), ".config");
}

export function stateHome(env: NodeJS.ProcessEnv = process.env): string {
  return xdg(env.XDG_STATE_HOME) ?? join(home(env), ".local", "state");
}

export function dataHome(env: NodeJS.ProcessEnv = process.env): string {
  return xdg(env.XDG_DATA_HOME) ?? join(home(env), ".local", "share");
}

/** Where the installer's clone of lathe lives, the one `lth update` moves between versions (#219). */
export function sourceDir(env?: NodeJS.ProcessEnv): string {
  return join(dataHome(env), "lth", "source");
}

/** Where lathe's stable copies live, each in a folder named by its commit. */
export function runtimesDir(env?: NodeJS.ProcessEnv): string {
  return join(dataHome(env), "lth", "runtime");
}

/** Where the user's own commands go, on PATH in most distributions; the XDG spec gives it no variable. */
export function binHome(env: NodeJS.ProcessEnv = process.env): string {
  return join(home(env), ".local", "bin");
}

/** The first program of this name the shell would run, as PATH names it. */
export function onPath(program: string): string | undefined {
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    const file = resolve(dir, program);

    try {
      accessSync(file, constants.X_OK);

      if (statSync(file).isFile()) return file;
    } catch {
      // Not here, or not one the shell would run.
    }
  }

  return undefined;
}

/** Where a task's worktree lives: outside the repo, keyed by the repo and the branch (ADR 0007). */
export function worktreeDir(id: string, branch: string, env?: NodeJS.ProcessEnv): string {
  return join(dataHome(env), "lth", "worktrees", ...id.split("/"), ...branch.split("/"));
}

/**
 * Where the repo's tasks are tested merged with their base, each run in a folder of its own, `<issue>.<process id>`:
 * outside the repo (ADR 0002).
 */
export function mergedDir(id: string, env?: NodeJS.ProcessEnv): string {
  return join(dataHome(env), "lth", "merged", ...id.split("/"), "checkouts");
}

/** This machine's own settings, apart from any repo (the vault folder). */
export function userConfigFile(env?: NodeJS.ProcessEnv): string {
  return join(configHome(env), "lth", "config.yaml");
}

/** Where a repo's config and state live: outside the repo, keyed by its id (ADR 0002). */
export function repoConfigFile(id: string, env?: NodeJS.ProcessEnv): string {
  return join(configHome(env), "lth", "repos", ...id.split("/")) + ".yaml";
}

export function repoStateDir(id: string, env?: NodeJS.ProcessEnv): string {
  return join(stateHome(env), "lth", "repos", ...id.split("/"));
}
