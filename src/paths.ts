import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { LthError } from "./output.ts";

/** An XDG variable's value, ignored when relative as the XDG spec says: it would resolve inside the repo. */
function xdg(value: string | undefined): string | undefined {
  return value && isAbsolute(value) ? value : undefined;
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

/** Where a repo's config and state live: outside the repo, keyed by its id (ADR 0002). */
export function repoConfigFile(id: string, env?: NodeJS.ProcessEnv): string {
  return join(configHome(env), "lth", "repos", ...id.split("/")) + ".yaml";
}

export function repoStateDir(id: string, env?: NodeJS.ProcessEnv): string {
  return join(stateHome(env), "lth", "repos", ...id.split("/"));
}
