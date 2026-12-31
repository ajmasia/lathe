import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { commandProblem } from "./env-local.ts";
import { git } from "./git.ts";
import { gitFacts } from "./gitfacts.ts";
import { repoIdentity } from "./identity.ts";
import { type Instructions, instructionsHere } from "./setup-instructions.ts";
import { REPO_WIKI, SHARED_FILE, sharedReport, type SharedReport } from "./shared.ts";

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

/** The install command of each package manager, by the lockfile it writes: one that never changes the lockfile. */
const INSTALLS: [string, string][] = [
  ["package-lock.json", "npm ci"],
  ["npm-shrinkwrap.json", "npm ci"],
  ["pnpm-lock.yaml", "pnpm install --frozen-lockfile"],
  ["yarn.lock", "yarn install --frozen-lockfile"],
  ["bun.lock", "bun install --frozen-lockfile"],
  ["bun.lockb", "bun install --frozen-lockfile"],
];

/** `worktree.setup`: what installs the repo's dependencies in a new worktree, which holds tracked files only. */
function worktreeSetup(root: string): Proposal {
  const key = "worktree.setup";
  const names = [...INSTALLS.map(([name]) => name), ".yarnrc.yml"];
  const tracked = git(root, "ls-files", "--", ...names).out.split("\n");
  const found = INSTALLS.filter(([name]) => tracked.includes(name));
  const commands = [...new Set(found.map(([, command]) => command))];
  const from = found.map(([name]) => name).join(", ");

  if (commands.length === 0) return { key, value: null, from: "no tracked lockfile of a known package manager" };

  if (commands.length > 1) return { key, value: null, from: `lockfiles of several package managers: ${from}` };

  // Yarn 2 and later, which .yarnrc.yml configures, renamed the option.
  const modern = from === "yarn.lock" && tracked.includes(".yarnrc.yml");

  return { key, value: modern ? "yarn install --immutable" : commands[0]!, from };
}

/** The options that run only the tests a change touches, by test runner. Vitest watches in a terminal without `--run`. */
const CHANGED: Record<string, string> = {
  jest: "--changedSince {base}",
  vitest: "--run --changed {base}",
};

/** The jest or vitest a test script runs, by name or by its file in node_modules, past what only starts it. */
function runnerOf(words: string[]): string | undefined {
  const program = words.find((w) => !/^(npx|node|cross-env|-.*|\w+=.*)$/.test(w)) ?? "";

  return /^(?:\S*node_modules\/\S*\/)?(jest|vitest)$/.exec(program.replace(/\.m?js$/, ""))?.[1];
}

/** `commands.test_changed`: the test script with its runner's own option added, when that option reaches the runner. */
function testChanged(script: unknown): Proposal {
  const key = "commands.test_changed";

  if (typeof script !== "string") return { key, value: null, from: "no package.json script test" };

  const words = script.trim().split(/\s+/);
  const runner = runnerOf(words);

  if (!runner) return { key, value: null, from: "the test script does not run jest or vitest itself" };

  if (/[;&|<>]/.test(script))
    return { key, value: null, from: `the test script runs more than ${runner}: an option added may not reach it` };

  if (words.some((w) => /^(-w|watch|dev|--watch(All)?(=true)?)$/.test(w)))
    return { key, value: null, from: `the test script leaves ${runner} watching` };

  // The script's own `--run` is enough: vitest refuses the option given twice.
  const added = words.some((w) => /^--run(=true)?$/.test(w)) ? CHANGED[runner]!.replace("--run ", "") : CHANGED[runner];

  return { key, value: `npm test -- ${added}`, from: `package.json script test, which runs ${runner}` };
}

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

/** The compose files docker looks for on its own. */
const COMPOSE = ["compose.yaml", "compose.yml", "docker-compose.yml", "docker-compose.yaml"];

/** The settings of the local environment (#227): a command from the package's scripts or a compose file; the user says the rest. */
function environment(root: string, read: ReturnType<typeof scripts>): Proposal[] {
  const script = (key: string, names: string[]): Proposal => {
    const name = "found" in read ? names.find((n) => typeof read.found[n] === "string") : undefined;

    if (name === undefined || !("found" in read))
      return { key, value: null, from: "found" in read ? `no package.json script for it (${names.join(", ")})` : read.missing };

    const problem = commandProblem(String(read.found[name]));

    if (problem) return { key, value: null, from: `package.json script ${name} is not for this machine: ${problem}` };

    return { key, value: `npm run ${name}`, from: `package.json script ${name}` };
  };

  const compose = git(root, "ls-files", "--", ...COMPOSE).out.split("\n")[0];
  const up = script("env.up", ["dev", "start", "serve"]);
  const composed = up.value === null && !!compose;

  return [
    { key: "env.url", value: null, from: "the repo does not say where its app answers: the user does" },
    composed ? { key: "env.up", value: "docker compose up", from: compose } : up,
    { key: "env.status", value: null, from: "a command that succeeds once the app answers, from env.url" },
    composed
      ? { key: "env.down", value: "docker compose down", from: compose }
      : { key: "env.down", value: null, from: "lth env down stops what env.up started: only for what that leaves running" },
    script("env.reset", ["db:reset", "reset"]),
    { key: "env.test_data", value: null, from: "what test data there is, and where: the user says it" },
    {
      key: "ui.paths",
      value: null,
      from: "unset, lathe's default set counts as the interface: components, markup, styles and templates; the user narrows it",
    },
  ];
}

/** `vault.place`: a wiki the repo already carries stays where it is; otherwise the user says where theirs goes. */
function wikiPlace(root: string): Proposal {
  const key = "vault.place";
  const marks = [`${REPO_WIKI}/AGENTS.md`, `${REPO_WIKI}/${SHARED_FILE}`];

  if (git(root, "ls-files", "--", ...marks).out !== "") return { key, value: "repo", from: `the repo's own wiki, ${REPO_WIKI}/` };

  return {
    key,
    value: null,
    from: `the user says where the project's wiki lives: in the repo (${REPO_WIKI}/), a folder outside it, or none`,
  };
}

/**
 * `lth setup detect`: what lathe can propose for a repo's config from the repo alone, reading only.
 * The setup skill confirms each value with the user before anything is written.
 */
export function detect(cwd: string): { repo: string; proposals: Proposal[]; instructions: Instructions; shared?: SharedReport } {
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

  proposals.push(wikiPlace(identity.root));
  proposals.push("found" in read ? testChanged(read.found.test) : { key: "commands.test_changed", value: null, from: read.missing });
  proposals.push(worktreeSetup(identity.root), ...environment(identity.root, read));

  const shared = sharedReport(cwd);

  return { repo: identity.id, proposals, instructions: instructionsHere(cwd), ...(shared ? { shared } : {}) };
}
