import { homedir } from "node:os";
import { join } from "node:path";

/** XDG base directories, with their defaults. */
export function configHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.XDG_CONFIG_HOME || join(env.HOME || homedir(), ".config");
}

export function stateHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.XDG_STATE_HOME || join(env.HOME || homedir(), ".local", "state");
}

/** Where a repo's config and state live: outside the repo, keyed by its id (ADR 0002). */
export function repoConfigFile(id: string, env?: NodeJS.ProcessEnv): string {
  return join(configHome(env), "lth", "repos", ...id.split("/")) + ".yaml";
}

export function repoStateDir(id: string, env?: NodeJS.ProcessEnv): string {
  return join(stateHome(env), "lth", "repos", ...id.split("/"));
}
