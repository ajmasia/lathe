import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { gitFacts } from "./gitfacts.ts";
import { repoIdentity } from "./identity.ts";

/** One proposed config value and where it came from, or null with why there is none. */
export interface Proposal {
  key: string;
  value: string | null;
  from: string;
}

/** Package scripts a repo's commands are read from, by the config key they fill. */
const SCRIPTS: [string, string[]][] = [
  ["commands.test", ["test"]],
  ["commands.typecheck", ["typecheck", "type-check", "tsc"]],
  ["commands.lint", ["lint"]],
  ["commands.format", ["format", "fmt"]],
];

/** The package's scripts, or why there are none to read. */
function scripts(root: string): { found: Record<string, unknown> } | { missing: string } {
  const file = join(root, "package.json");

  if (!existsSync(file)) return { missing: "no package.json" };

  try {
    const value = (JSON.parse(readFileSync(file, "utf8")) as { scripts?: unknown } | null)?.scripts;

    return { found: value && typeof value === "object" ? (value as Record<string, unknown>) : {} };
  } catch {
    return { missing: "package.json is not valid JSON: fix it, then detect again" };
  }
}

/**
 * `lth setup detect`: what lathe can propose for a repo's config from the repo alone, reading only.
 * The setup skill confirms each value with the user before anything is written.
 */
export function detect(cwd: string): { repo: string; proposals: Proposal[] } {
  const identity = repoIdentity(cwd);
  const proposals: Proposal[] = [];
  const onGitHub = identity.source === "remote" && identity.id.startsWith("github.com/");

  for (const key of ["tracker", "forge"]) {
    proposals.push(
      onGitHub
        ? { key, value: "github", from: `the remote, ${identity.id}` }
        : {
            key,
            value: null,
            from: identity.source === "remote" ? `the remote ${identity.id} is not on github.com` : "the repo has no remote",
          },
    );
  }

  try {
    const facts = gitFacts(cwd);

    proposals.push({ key: "git.base", value: facts.base, from: `git (${facts.baseSource})` });
  } catch (e) {
    proposals.push({ key: "git.base", value: null, from: e instanceof Error ? e.message : String(e) });
  }

  // The working tree's top, from the identity: it holds the package even when no base branch is found.
  const read = scripts(identity.root);

  for (const [key, names] of SCRIPTS) {
    const name = "found" in read ? names.find((n) => typeof read.found[n] === "string") : undefined;

    proposals.push(
      name
        ? { key, value: `npm run ${name}`.replace(/^npm run test$/, "npm test"), from: `package.json script ${name}` }
        : { key, value: null, from: "found" in read ? "no package.json script for it" : read.missing },
    );
  }

  return { repo: identity.id, proposals };
}
