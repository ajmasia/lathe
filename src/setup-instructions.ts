/**
 * The project's instructions for agents (#343, ADR 0043): an `AGENTS.md` the setup skill writes from the repo, and the
 * agent's own file that only imports it, offered when the repo has neither. They go on a branch of the base, for a pull
 * request, on the user's OK to their exact text; the checkout and its index stay as they are.
 */
import { lstatSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { adapterFor } from "./agent/index.ts";
import { git, gitFed, gitRaw } from "./git.ts";
import { localBase } from "./gitfacts.ts";
import { repoIdentity } from "./identity.ts";
import { headingsIn } from "./markdown.ts";
import { act, done, fail, LthError, type Result } from "./output.ts";
import { hashOf, quoted, readBody, scan } from "./publish.ts";

const FILE = "AGENTS.md";

const BRANCH = "docs/agent-instructions";

const MESSAGE = "docs: add instructions for coding agents";

/** The parts of the text, after its title and what the project is. */
const PARTS = ["Commands", "Layout", "Conventions"];

/** What the repo has of its instructions. */
export interface Instructions {
  /** Whether setup may offer them: the repo has none, on no branch of lathe's either. */
  offer: boolean;
  /** The files already there, in the checkout or on the base. */
  there: string[];
  /** lathe's branch with them, not merged yet. */
  branch?: string;
}

/** Whether the checkout has something at `path`, a link that leads nowhere included, whatever its case. */
function inCheckout(root: string, path: string): boolean {
  try {
    const folder = join(root, dirname(path));
    const name = path.slice(path.lastIndexOf("/") + 1).toLowerCase();

    return lstatSync(folder).isDirectory() && readdirSync(folder).some((f) => f.toLowerCase() === name);
  } catch {
    return false;
  }
}

/** The base as origin last had it, and the local one: the commits a file may already be in. */
const basesOf = (cwd: string, base: string) =>
  [`refs/remotes/origin/${base}`, `refs/heads/${base}`].filter((r) => gitRaw(cwd, "rev-parse", "--verify", "--quiet", `${r}^{commit}`).ok);

function read(cwd: string, bases: string[]): Instructions {
  const { root } = repoIdentity(cwd);
  const own = adapterFor().projectInstructions;
  const tracked = bases.flatMap((ref) => gitRaw(root, "ls-tree", "-r", "-z", "--name-only", "--full-tree", ref).out.split("\0"));
  const names = new Set(tracked.map((f) => f.toLowerCase()));
  const there = [FILE, ...(own ? [own.file, ...own.also] : [])].filter((f) => names.has(f.toLowerCase()) || inCheckout(root, f));

  if (there.length > 0) return { offer: false, there };

  const waits = [`refs/heads/${BRANCH}`, `refs/remotes/origin/${BRANCH}`].some((r) => git(cwd, "show-ref", "--verify", "--quiet", r).ok);

  return waits ? { offer: false, there, branch: BRANCH } : { offer: true, there };
}

/** What the repo in `cwd` has, for setup and doctor: with no base to look at, what its checkout says. */
export function instructionsHere(cwd: string): Instructions {
  let base;

  try {
    base = localBase(cwd);
  } catch {
    // A config that cannot be read is told by what reads it.
  }

  return read(cwd, base === undefined ? [] : basesOf(cwd, base));
}

/** Doctor's note: whether an agent, or a person, that opens the repo without lathe finds its instructions. */
export function instructionsNote(cwd: string): { name: string; ok: boolean; detail: string } {
  const name = "agent instructions";
  let found;

  try {
    found = instructionsHere(cwd);
  } catch (e) {
    if (e instanceof LthError) return { name, ok: false, detail: e.message };

    throw e;
  }

  if (found.there.includes(FILE)) return { name, ok: true, detail: `the repo has an ${FILE}` };

  const why = found.offer
    ? "ask the agent to set them up (lth-setup)"
    : found.branch
      ? `they wait on the branch ${found.branch} for their pull request`
      : `lathe proposes none over ${found.there.join(", ")}, which the repo has`;

  return { name, ok: false, detail: `no ${FILE}, which many coding agents read: ${why}` };
}

/** What the text lacks to be enough for someone without lathe, if anything. */
function lackOf(text: string): string | undefined {
  const lines = text.split(/\r?\n/);
  const heads = headingsIn(text);
  const [title] = heads;

  // The headings inside a part are no text of its own.
  const inHeading = (n: number) => heads.some((h) => h.start <= n && n < h.end);

  const filled = (i: number) => {
    const { end, level } = heads[i]!;
    const next = heads.slice(i + 1).find((h) => h.level <= level);

    return lines.slice(end, next?.start).some((l, n) => l.trim() !== "" && !inHeading(end + n));
  };

  if (title?.level !== 1 || lines.slice(0, title.start).some((l) => l.trim() !== "")) return "a first line `# <the project's name>`";

  if (lines.slice(title.end, heads[1]?.start).every((l) => l.trim() === "")) return "what the project is, right under its title";

  const missing = PARTS.filter((part) => !heads.some((h, i) => h.level === 2 && h.words === part && filled(i)));

  return missing.length > 0 ? missing.map((m) => `a \`## ${m}\` part with its text`).join(", ") : undefined;
}

/** Commits the files on a new branch from `start`, with no checkout: neither the user's files nor their index are touched. */
function commit(root: string, start: string, files: { file: string; text: string }[]): string {
  const run = (input: string, ...args: string[]) => {
    const r = gitFed(root, input, ...args);

    if (!r.ok) throw new LthError(`git ${args[0]} failed, so there is no branch: ${r.err}`, "fix what git says, then run it again");

    return r.out;
  };

  const entries = files.map(({ file, text }) => `100644 blob ${run(text, "hash-object", "-w", "--stdin").trim()}\t${file}\0`);
  const tree = run(run("", "ls-tree", "-z", "--full-tree", start) + entries.join(""), "mktree", "-z", "--missing").trim();
  // `git commit` signs when the user asked for it; its plumbing has to be told.
  const sign = git(root, "config", "--type=bool", "commit.gpgsign").out === "true" ? ["-S"] : [];
  const made = run(MESSAGE, "commit-tree", ...sign, "-p", start, tree).trim();

  // Only a new branch: one made meanwhile is not moved.
  run("", "update-ref", "-m", "lth setup instructions", `refs/heads/${BRANCH}`, made, "0".repeat(made.length));

  return made;
}

/**
 * `lth setup instructions --body-file <f> [--approve <hash>]`: the preview of the `AGENTS.md` in `file` and of the agent's
 * file that imports it, then, with the hash the user approved, both on a branch ready for a pull request. In a repo that
 * has any of them, nothing.
 */
export function proposeInstructions(cwd: string, home: string, opts: { file: string; approve?: string }): Result {
  const { root, id } = repoIdentity(cwd);
  const base = localBase(cwd);
  const bases = base === undefined ? [] : basesOf(cwd, base);
  const [ref] = bases;

  if (base === undefined || ref === undefined)
    return fail("no base branch to start from", "set it first: lth config set git.base <branch>");

  const found = read(cwd, bases);

  if (found.branch)
    return act(
      `the instructions already wait on the branch ${BRANCH}`,
      "open its pull request, or delete the branch to start again",
      found,
    );

  if (!found.offer)
    return act(
      `the repo already has ${found.there.join(", ")}: lathe never changes them, and proposes nothing over them`,
      "say so to the user; the change is theirs to make",
      found,
    );

  const text = `${readBody(opts.file, `the ${FILE}`).trimEnd()}\n`;
  const lack = lackOf(text);

  if (lack) return fail(`the ${FILE} lacks ${lack}`, "write it from the repo, then preview again");

  if (/\blth\b/i.test(text))
    return fail(`the ${FILE} names lathe's commands or skills: it must be enough without lathe`, "take them out, then preview again");

  const { findings, warning } = scan(text, cwd, home, `the ${FILE}`);

  if (findings.length > 0)
    return fail(
      `the ${FILE} would put ${findings.map((f) => f.kind).join(", ")} in the repo`,
      "take it out of the text, then preview again",
    );

  const own = adapterFor().projectInstructions;
  const files = [{ file: FILE, text }, ...(own ? [{ file: own.file, text: own.text }] : [])];
  const hash = hashOf("setup instructions", id, `${BRANCH} from ${base}`, JSON.stringify(files));
  const warned = warning ? { warning } : {};

  if (opts.approve !== hash)
    return act(
      (opts.approve === undefined ? "" : "the approved hash is not this preview's, so nothing was written; ") +
        "preview: show the user each file's exact text (files), and write them only after their OK",
      `after the user's OK: lth setup instructions --body-file ${quoted(opts.file)} --approve ${hash}`,
      { files, branch: BRANCH, base, hash, ...warned },
    );

  const start = git(root, "rev-parse", `${ref}^{commit}`).out;

  return done({
    branch: BRANCH,
    base,
    commit: commit(root, start, files),
    files: files.map((f) => f.file),
    next: `the branch is ready for a pull request onto ${base}: nothing was pushed`,
    ...warned,
  });
}
