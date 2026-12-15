import type { Forge, Tracker } from "../contract.ts";
import { getValue, readRepoConfig } from "../config.ts";
import { repoIdentity } from "../identity.ts";
import { LthError } from "../output.ts";
import { clickupTracker } from "./clickup.ts";
import { githubTracker } from "./github.ts";
import { toolTracker } from "./tool.ts";

/** The repo's `clickup.*` settings: its workspace, its list and the statuses lathe's steps map to. */
function clickupOf(repoId: string) {
  const doc = readRepoConfig(repoId);

  const text = (key: string) => {
    const v = getValue(doc, key);

    return typeof v === "string" && v !== "" ? v : undefined;
  };

  const map = getValue(doc, "clickup.statuses");
  const statuses = Object.fromEntries(
    Object.entries(map !== null && typeof map === "object" && !Array.isArray(map) ? map : {}).filter(
      (e): e is [string, string] => typeof e[1] === "string" && e[1] !== "",
    ),
  );

  return { workspace: text("clickup.workspace"), list: text("clickup.list"), statuses };
}

/** An adapter by name: `github` for the repo's own GitHub remote, `clickup`, or `tool:<name>` for `lth-tool-<name>`. */
export function trackerNamed(name: string, cwd: string): Tracker & Forge {
  if (name.startsWith("tool:") && /^tool:[A-Za-z0-9][A-Za-z0-9_-]*$/.test(name)) return toolTracker(name.slice(5));

  if (name === "clickup") return clickupTracker(clickupOf(repoIdentity(cwd).id));

  if (name === "github") {
    const { id, source } = repoIdentity(cwd);

    if (source !== "remote")
      throw new LthError("this repo has no remote to find its GitHub repo from", "add the GitHub remote as origin, then run lth again");

    const [host, ...path] = id.split("/");

    return githubTracker({ host: host!, repo: path.join("/") });
  }

  throw new LthError(`unknown tracker: ${name}`, "use github, clickup or tool:<name> (an executable lth-tool-<name> on PATH)");
}

/** The repo's tracker: `tracker` in its config, else GitHub when its remote is on github.com. */
export function trackerFor(cwd: string): Tracker & Forge {
  const { id } = repoIdentity(cwd);
  const configured = getValue(readRepoConfig(id), "tracker");

  if (typeof configured === "string" && configured !== "") return trackerNamed(configured, cwd);

  if (id.startsWith("github.com/")) return trackerNamed("github", cwd);

  throw new LthError("this repo has no tracker set", "set it with lth config set tracker github (or clickup, or tool:<name>)");
}

/**
 * The repo's forge: `forge` in its config, else the tracker's own adapter when it is a forge too (GitHub
 * is both; an external adapter says so in its capabilities), else GitHub when the remote is on github.com.
 */
export function forgeFor(cwd: string): Forge {
  const { id } = repoIdentity(cwd);
  const configured = getValue(readRepoConfig(id), "forge");

  if (typeof configured === "string" && configured !== "") return trackerNamed(configured, cwd);

  const tracker: Tracker & Forge & { contracts?: string[] } = trackerFor(cwd);

  if (tracker.name === "github" || (tracker.name.startsWith("tool:") && tracker.contracts?.includes("forge"))) return tracker;

  if (id.startsWith("github.com/")) return trackerNamed("github", cwd);

  throw new LthError(
    `${tracker.name} is not a forge, and this repo has no forge set`,
    "set it with lth config set forge github (or tool:<name>)",
  );
}
