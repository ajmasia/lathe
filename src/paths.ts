import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

/** An XDG variable's value, ignored when relative as the XDG spec says: it would resolve inside the repo. */
function xdg(value: string | undefined): string | undefined {
  return value && isAbsolute(value) ? value : undefined;
}

/** XDG base directories, with their defaults. */
export function configHome(env: NodeJS.ProcessEnv = process.env): string {
  return xdg(env.XDG_CONFIG_HOME) ?? join(env.HOME || homedir(), ".config");
}

export function stateHome(env: NodeJS.ProcessEnv = process.env): string {
  return xdg(env.XDG_STATE_HOME) ?? join(env.HOME || homedir(), ".local", "state");
}

/** Where a repo's config and state live: outside the repo, keyed by its id (ADR 0002). */
export function repoConfigFile(id: string, env?: NodeJS.ProcessEnv): string {
  return join(configHome(env), "lth", "repos", ...id.split("/")) + ".yaml";
}

export function repoStateDir(id: string, env?: NodeJS.ProcessEnv): string {
  return join(stateHome(env), "lth", "repos", ...id.split("/"));
}
