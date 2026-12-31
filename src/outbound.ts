import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { gitRaw } from "./git.ts";
import { repoIdentity } from "./identity.ts";
import { carriedBy, keepsBranches } from "./outbound-refs.ts";
import { blankAllowed, gitleaks, privateOf, scanChunk, type Chunk, type Finding, type Private } from "./scanner.ts";

/** Commits more than this many unpushed are scanned up to it, with a warning. */
export const MAX_COMMITS = 200;

/** The scan gives up after this long, well inside the hook's timeout, and the command goes ahead loudly. */
const BUDGET_MS = 6000;

let budget = BUDGET_MS;

/**
 * For tests in-process only: more time for the scan on a slow machine, never less than a real push
 * gets (ms below it, or 0, give it back). Not read from the environment, so nothing an agent sets can
 * change it.
 */
export function allowScanTime(ms: number): void {
  budget = Math.max(BUDGET_MS, ms);
}

/** How long a scan may take now. */
export const scanBudget = () => budget;

/** Untracked files larger than this are not read when a `git add` comes first. */
const MAX_FILE = 1024 * 1024;

export type GitAction = "commit" | "push";

/** A redirection's operator with the blanks after it; `<(` and `>(` start a command instead. */
const REDIRECTION = /^(?:&>>?|<<<|<>|>>|>\||[<>]&?)(?!\()(?:[ \t]|\\\n)*/;

/** An operator and its blanks are looked for in this many characters, so a long command is not copied at each one. */
const MAX_REDIRECTION = 200;

const SEPARATORS = new Set([";", "&&", "||", "|", "&", "\n", "(", ")"]);

/**
 * A command's words, with quoted text kept whole (quotes dropped, `\"` kept inside double quotes)
 * and the separators `;`, `&&`, `||`, `|`, `&`, parentheses and newlines as words of their own. A
 * heredoc's body is one word, marked by a leading NUL, placed before the newline that ends its line. A redirection
 * (`2>&1`, `&> log`) is left out, with where it goes, and so is a comment; a line that ends in `\` goes on in the next.
 * Not a shell parser (ADR 0003): no expansion, no substitution; only enough to tell words apart.
 */
export function commandWords(command: string): string[] {
  const words: string[] = [];
  const pending: { delim: string; tabs: boolean }[] = [];
  let word = "";
  let open = false;
  // The word being read is where a redirection goes.
  let redirected = false;

  const end = () => {
    if (open && !redirected) words.push(word);

    word = "";
    open = false;
    redirected = false;
  };

  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
    const pair = command.slice(i, i + 2);
    const redirection = /[<>&]/.test(c) ? REDIRECTION.exec(command.slice(i, i + MAX_REDIRECTION)) : null;

    if (c === "#" && !open) {
      // A comment, whose quotes and last backslash mean nothing; the newline that ends it is read next.
      const next = command.indexOf("\n", i);

      i = (next < 0 ? command.length : next) - 1;
    } else if (pair === "$'") {
      // `$'don\'t'`: a quote whose backslashes escape; its `$` stays, as what they stand for is not read.
      const text = /^\$'((?:[^'\\]|\\[^])*)/.exec(command.slice(i))![1]!;

      word += "$" + text;
      open = true;
      i += text.length + 2;
    } else if (c === "'") {
      const close = command.indexOf(c, i + 1);
      const stop = close < 0 ? command.length : close;

      word += command.slice(i + 1, stop);
      open = true;
      i = stop;
    } else if (c === '"') {
      open = true;

      for (i++; i < command.length && command[i] !== '"'; i++) {
        if (command[i] === "\\" && i + 1 < command.length && '"\\$`'.includes(command[i + 1]!)) i++;

        word += command[i];
      }
    } else if (pair === "\\\n") {
      i++;
    } else if (c === "\\" && i + 1 < command.length) {
      word += command[++i];
      open = true;
    } else if (pair === "<<" && command[i + 2] !== "<") {
      end();
      words.push("<<");

      const m = /^<<(-?)[ \t]*(?:'([^']*)'|"([^"]*)"|([^\s;&|()<>]+))/.exec(command.slice(i));

      if (m) {
        pending.push({ delim: m[2] ?? m[3] ?? m[4] ?? "", tabs: m[1] === "-" });
        i += m[0].length - 1;
      } else i++;
    } else if (c === "\n" && pending.length > 0) {
      end();

      let at = i + 1;

      for (const { delim, tabs } of pending.splice(0)) {
        const lines: string[] = [];

        while (at < command.length) {
          const next = command.indexOf("\n", at);
          const stop = next < 0 ? command.length : next;
          const line = command.slice(at, stop);

          at = stop + 1;

          // Bash strips a `<<-` body's leading tabs, the closing line's included.
          const text = tabs ? line.replace(/^\t+/, "") : line;

          if (text === delim) break;

          lines.push(text + "\n");
        }

        words.push("\0" + lines.join(""));
      }

      words.push("\n");
      i = at - 1;
    } else if (pair === "&&" || pair === "||") {
      end();
      words.push(pair);
      i++;
    } else if (redirection) {
      // The digits right before it are the stream it redirects.
      if (/^\d+$/.test(word)) open = false;

      end();
      redirected = true;
      i += redirection[0].length - 1;
    } else if (SEPARATORS.has(c)) {
      end();
      words.push(c);
    } else if (/\s/.test(c)) end();
    else {
      word += c;
      open = true;
    }
  }

  end();

  return words;
}

/** Words that run the command after them: `timeout 60 git push`, `rtk bypass git push`. */
const WRAPPERS = new Set([
  "sudo",
  "env",
  "nice",
  "nohup",
  "time",
  "command",
  "exec",
  "timeout",
  "rtk",
  "bypass",
  "{",
  "(",
  "if",
  "then",
  "else",
  "do",
  "while",
  "until",
  "!",
]);

/** Wrapper options that take a value: `nice -n 5`, `timeout -s KILL 60`. */
const WRAPPER_VALUES = new Set(["-n", "-s", "-k", "-u", "-g", "--signal", "--kill-after"]);

export interface GitCall {
  action: GitAction;
  /** The words after the action. */
  words: string[];
  /** The folder `git -C` names, resolved later against the cwd. */
  dir?: string;
  /**
   * What a `git add` earlier in the same command stages, so the index the commit uses is not built
   * yet: the paths it names (none: the whole tree), and whether untracked files come too (not with `-u`).
   */
  added?: { paths: string[]; untracked: boolean };
  /** A commit message given on stdin (`-F -`) by a heredoc. */
  message?: string;
  /** Something before it, or its own global options, may change what it sends: a merge, a switch, `-c`, a script. */
  unsure?: boolean;
  /** A `git commit` runs before it in the same command. */
  committed?: boolean;
}

/** When a part runs after the one before it: when it worked, when it failed, beside it in a pipe, or either way. */
export type Joined = "&&" | "||" | "|" | ";";

/** A program a shell command starts: its words, the program's first, and the folder an earlier `cd` in the same command named. */
export interface ProgramCall {
  /** None for a part that only sets variables. */
  words: string[];
  cd?: string;
}

/**
 * What a shell command does, in order: run a program, or open and close a group (`( )`, `{ }`, a condition or a loop).
 * An optional group, a condition or a loop, may work with none of its body run.
 */
export type Step =
  { kind: "run"; joined: Joined; program: ProgramCall } | { kind: "open"; joined: Joined } | { kind: "close"; optional: boolean };

/** Words that open a group, with the one that closes it. */
const GROUPS = new Map([
  ["{", "}"],
  ["if", "fi"],
  ["for", "done"],
  ["select", "done"],
  ["while", "done"],
  ["until", "done"],
  ["case", "esac"],
]);

/** How a separator joins what follows it; a parenthesis alone breaks no chain of `&&`. */
function joinedBy(separator: string | undefined): Joined {
  if (separator === "||" || separator === "|") return separator;

  return separator === "&&" || separator === "(" || separator === ")" ? "&&" : ";";
}

/** Whether an empty part between two separators keeps the first: `a &&` then `b` on the next line, `&& (`, `|&`. */
const keepsJoined = (before: string | undefined, separator: string | undefined) =>
  before !== ")" && (separator === "\n" || separator === "(" || (before === "|" && separator === "&"));

/**
 * The steps of a shell command, read from its words: a program is the first word of each part, after variable
 * assignments and wrapper words. One built at run time is not seen (ADR 0003).
 */
export function commandSteps(command: string): Step[] {
  const out: Step[] = [];
  const words = commandWords(command);
  let cd: string | undefined;
  const outer: (string | undefined)[] = [];
  // What closes each group open now.
  const closers: string[] = [];
  let joined: Joined = ";";
  let before: string | undefined;
  let start = 0;

  const open = (closer: string) => {
    out.push({ kind: "open", joined });
    closers.push(closer);
    joined = ";";
  };

  /** Closes the last group when `word` is what does. */
  const close = (word: string | undefined) => {
    if (word === undefined || closers.at(-1) !== word) return false;

    closers.pop();
    out.push({ kind: "close", optional: word !== ")" && word !== "}" });

    return true;
  };

  while (start < words.length) {
    let stop = start;

    while (stop < words.length && !SEPARATORS.has(words[stop]!)) stop++;

    const part = words.slice(start, stop);
    const separator = words[stop];

    start = stop + 1;

    let i = 0;

    for (;;) {
      const w = part[i];

      if (w === undefined) break;

      const closer = GROUPS.get(w);

      if (closer) open(closer);

      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w) || WRAPPERS.has(w)) i++;
      else if (w.startsWith("-") || /^\d+(\.\d+)?[smhd]?$/.test(w)) i += WRAPPER_VALUES.has(w) ? 2 : 1;
      else break;
    }

    if (part[i] === "cd" && part[i + 1]) cd = within(cd, part[i + 1]!);

    if (part.length > 0 && !close(part[i])) {
      out.push({ kind: "run", joined, program: { words: part.slice(i), ...(cd === undefined ? {} : { cd }) } });
    }

    if (part.length > 0 || !keepsJoined(before, separator)) joined = joinedBy(separator);

    if (separator === "(") {
      outer.push(cd);
      open(")");
    } else if (separator === ")") {
      cd = outer.pop();
      close(")");
    }

    before = separator;
  }

  return out;
}

/** The programs a shell command starts, in order. */
export const programCalls = (command: string): ProgramCall[] =>
  commandSteps(command).flatMap((step) => (step.kind === "run" ? [step.program] : []));

/** A git subcommand a program call runs, with the folder it runs in, resolved later against the cwd. */
export interface Subcommand {
  name: string;
  /** The words after it. */
  words: string[];
  dir?: string;
  /** Its global options name the repo another way (`--git-dir`, `--work-tree`): `dir` does not say which. */
  elsewhere: boolean;
  /** Its global options change git's settings for it (`-c`, `--config-env`). */
  overrides: boolean;
}

/** The git subcommand of a program call, its global options skipped, `-C` kept; undefined when it is not git. */
export function gitSubcommand({ words, cd }: ProgramCall): Subcommand | undefined {
  if (words[0] !== "git" && !words[0]?.endsWith("/git")) return undefined;

  let i = 1;
  let dir: string | undefined;
  let elsewhere = false;
  let overrides = false;

  while (i < words.length && words[i]!.startsWith("-")) {
    const w = words[i]!;

    if (w === "-C") dir = within(dir, words[i + 1] ?? ".");

    // `git --help commit` shows a page and runs nothing.
    if (w === "--help" || w === "-h") return undefined;

    if (/^--(git-dir|work-tree)(=|$)/.test(w)) elsewhere = true;

    if (w === "-c" || w.startsWith("--config-env")) overrides = true;

    i += ["-C", "-c", "--git-dir", "--work-tree", "--namespace"].includes(w) ? 2 : 1;
  }

  const name = words[i];

  if (name === undefined) return undefined;

  return { name, words: words.slice(i + 1), dir: dir === undefined ? cd : within(cd, dir), elsewhere, overrides };
}

/** The `git commit` and `git push` a shell command runs, with what a `git add` before them stages. */
export function gitActions(command: string): GitCall[] {
  const out: GitCall[] = [];
  let added: GitCall["added"];
  const programs = programCalls(command).map((program) => ({ program, git: gitSubcommand(program) }));
  // A loop's body also runs before its condition is read again.
  const loops = commandWords(command).some((w) => w === "while" || w === "until");
  let changed = loops && programs.some(({ program, git }) => git?.name !== "push" && !keepsBranches(program, git));

  for (const { program, git } of programs) {
    const commits = out.filter((call) => call.action === "commit");
    // A commit made in another folder may be in another worktree of the repo, where a merge is not seen from here.
    const unsure = changed || git?.elsewhere || git?.overrides || commits.some((call) => call.dir !== git?.dir);

    changed ||= !keepsBranches(program, git);

    if (!git) continue;

    if (git.name === "add") added = addedBy(git.words, added);

    if (git.name !== "commit" && git.name !== "push") continue;

    const rest = git.words;
    // `-F -`, also at the end of a cluster of short options (`-aF -`, `-aF-`).
    const stdin = rest.some(
      (w, k) => ((w === "--file" || /^-[^-umSCct]*F$/.test(w)) && rest[k + 1] === "-") || w === "--file=-" || /^-[^-umSCct]*F-$/.test(w),
    );
    const body = rest.find((w) => w.startsWith("\0"));

    out.push({
      action: git.name,
      words: rest.filter((w) => !w.startsWith("\0")),
      dir: git.dir,
      added,
      ...(stdin && body ? { message: body.slice(1) } : {}),
      ...(unsure ? { unsure } : {}),
      ...(commits.length > 0 ? { committed: true } : {}),
    });
  }

  return out;
}

/** `dir` taken from `base`: an absolute `dir` as it is, one from the home (`~`, `~/x`) from there, a relative one joined to `base`. */
function within(base: string | undefined, dir: string): string {
  const path = dir.replace(/^~(?=\/|$)/, () => process.env.HOME || homedir());

  return base === undefined || isAbsolute(path) ? path : join(base, path);
}

/** What a `git add` with these words stages, merged with what earlier adds staged. */
function addedBy(words: string[], before: GitCall["added"]): GitCall["added"] {
  const paths = words.filter((w) => !w.startsWith("-") && !w.startsWith("\0"));
  const whole = words.some((w) => ["-A", "--all", "-u", "--update"].includes(w));

  if (paths.length === 0 && !whole) return before;

  const untracked = !words.some((w) => w === "-u" || w === "--update");
  const merged = before && (before.paths.length === 0 || paths.length === 0) ? [] : [...(before?.paths ?? []), ...paths];

  return { paths: merged, untracked: untracked || (before?.untracked ?? false) };
}

function run(cwd: string, ...args: string[]): string {
  const r = gitRaw(cwd, ...args);

  if (!r.ok) throw new Error(`git ${args[0]} failed: ${r.err.split("\n")[0]}`);

  return r.out;
}

const hasHead = (cwd: string) => gitRaw(cwd, "rev-parse", "--verify", "--quiet", "HEAD").ok;

/**
 * The added lines of a diff, each file's run as one chunk at its line in the new file. Hunks are read
 * by their line counts, so a line whose content starts with `++ ` or `-- ` is never taken for a header.
 */
export function diffChunks(diff: string, prefix = ""): Chunk[] {
  const chunks: Chunk[] = [];
  let file = "";
  let line = 0;
  let oldLeft = 0;
  let newLeft = 0;
  let current: Chunk | undefined;

  const flush = () => {
    if (current && current.text) chunks.push(current);

    current = undefined;
  };

  for (const raw of diff.split("\n")) {
    if (oldLeft > 0 || newLeft > 0) {
      if (raw.startsWith("+")) {
        current ??= { where: prefix + file, line, text: "" };
        current.text += (current.text ? "\n" : "") + raw.slice(1);
        line++;
        newLeft--;
      } else if (raw.startsWith("-")) {
        flush();
        oldLeft--;
      } else if (!raw.startsWith("\\")) {
        flush();
        line++;
        oldLeft--;
        newLeft--;
      }

      continue;
    }

    flush();

    const hunk = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(raw);

    if (hunk) {
      oldLeft = hunk[1] === undefined ? 1 : Number(hunk[1]);
      line = Number(hunk[2]);
      newLeft = hunk[3] === undefined ? 1 : Number(hunk[3]);
    } else if (raw.startsWith("+++ ")) file = raw.slice(4).replace(/^b\//, "");
  }

  flush();

  return chunks;
}

/** The message a commit command carries: its `-m` values, the file `-F` names, or a heredoc on stdin. */
function messageChunks(cwd: string, words: string[], stdin?: string): Chunk[] {
  const chunks: Chunk[] = stdin === undefined ? [] : [{ where: "the commit message", text: stdin }];

  for (let i = 0; i < words.length; i++) {
    const w = words[i]!;
    const next = words[i + 1];

    if ((w === "-m" || w === "--message" || /^-[a-zA-Z]*m$/.test(w)) && next !== undefined) {
      chunks.push({ where: "the commit message", text: next });
    } else if (w.startsWith("--message=")) chunks.push({ where: "the commit message", text: w.slice(10) });
    else if (/^-m./.test(w)) chunks.push({ where: "the commit message", text: w.slice(2) });

    let file: string | undefined;

    if ((w === "-F" || w === "--file") && next) file = next;
    else if (w.startsWith("--file=")) file = w.slice(7);
    else if (/^-F./.test(w)) file = w.slice(2);

    if (!file || file === "-") continue;

    try {
      chunks.push({ where: "the commit message", text: readFileSync(resolve(cwd, file), "utf8") });
    } catch {
      // git itself will refuse a message file it cannot read.
    }
  }

  return chunks;
}

/** Untracked files a `git add` before the commit may stage, as chunks; large or binary files are left out. */
function untrackedChunks(cwd: string, paths: string[], deadline: number): Chunk[] {
  const chunks: Chunk[] = [];
  const top = run(cwd, "rev-parse", "--show-toplevel").trim();
  const listed = run(cwd, "ls-files", "--others", "--exclude-standard", "--full-name", "-z", "--", ...paths);

  for (const file of listed.split("\0").filter(Boolean)) {
    if (Date.now() > deadline) throw new Error(`the scan took longer than ${budget / 1000} s`);

    const path = join(top, file);

    try {
      if (statSync(path).size > MAX_FILE) continue;

      const text = readFileSync(path, "utf8");

      if (!text.includes("\0")) chunks.push({ where: file, line: 1, text });
    } catch {
      // A file gone or unreadable is not committed either.
    }
  }

  return chunks;
}

const diffArgs = ["--no-color", "--no-ext-diff", "-U0", "--no-renames"];

/**
 * What a commit would carry: the staged changes and its message; with `-a`, every tracked change; after
 * a `git add` in the same command, what that add will stage (the paths it names, tracked changes, or
 * everything, untracked files included).
 */
export function commitChunks(cwd: string, call: GitCall, deadline: number): Chunk[] {
  const all = call.words.some((w) => w === "--all" || /^-[a-zA-Z]*a[a-zA-Z]*$/.test(w));
  const chunks = diffChunks(run(cwd, "diff", all && hasHead(cwd) ? "HEAD" : "--cached", ...diffArgs));

  if (call.added) {
    chunks.push(...diffChunks(run(cwd, "diff", ...diffArgs, "--", ...call.added.paths)));

    if (call.added.untracked) chunks.push(...untrackedChunks(cwd, call.added.paths, deadline));
  }

  return [...chunks, ...messageChunks(cwd, call.words, call.message)];
}

/** A ref's short name: `v1` for `refs/tags/v1`. */
const shortName = (ref: string) => ref.replace(/^(refs\/)?(heads|tags)\//, "");

/** The local tags a push names or carries (`--tags`, `--follow-tags`, `--mirror`, `push.followTags`, or by name). */
function pushedTags(cwd: string, words: string[], names: string[]): string[] {
  const tags = run(cwd, "tag", "--list").split("\n").filter(Boolean);

  const follow = gitRaw(cwd, "config", "--bool", "push.followTags").out.trim() === "true";

  if (follow || words.some((w) => w === "--tags" || w === "--follow-tags" || w === "--mirror")) return tags;

  const named = new Set(names.map((name) => name.replace(/^(refs\/)?tags\//, "")));

  return tags.filter((t) => named.has(t));
}

/** The local branches whose names a push of every branch creates: the current one, and those with a commit in `shas`. */
function unpushedBranches(cwd: string, shas: string[]): string[] {
  const tips = new Set(shas);
  const refs = run(cwd, "for-each-ref", "--format=%(objectname) %(refname:short)", "refs/heads").split("\n").filter(Boolean);
  const current = gitRaw(cwd, "symbolic-ref", "--quiet", "--short", "HEAD").out.trim();

  return refs
    .map((ref) => ({ sha: ref.slice(0, ref.indexOf(" ")), name: ref.slice(ref.indexOf(" ") + 1) }))
    .filter(({ sha, name }) => tips.has(sha) || name === current)
    .map(({ name }) => name);
}

/**
 * What a push would carry: every commit no remote has that it reaches, from the branches and tags it names, the current
 * branch when it names none, or every local branch when it sends them all or that is in doubt; the names it creates, and
 * annotated tag messages.
 */
export function pushChunks(cwd: string, call: GitCall, deadline: number): { chunks: Chunk[]; truncated: boolean } {
  const carried = carriedBy(cwd, call);

  const tags = pushedTags(cwd, call.words, carried.tags);
  const all = carried.every ? [...(hasHead(cwd) ? ["HEAD"] : []), "--branches"] : [];
  const starts = [...all, ...carried.starts, ...tags.map((t) => `refs/tags/${t}`)];
  const shas =
    starts.length === 0
      ? []
      : run(cwd, "rev-list", `--max-count=${MAX_COMMITS + 1}`, ...starts, "--not", "--remotes")
          .split("\n")
          .filter(Boolean);
  let truncated = shas.length > MAX_COMMITS;
  const chunks: Chunk[] = [];

  for (const tag of tags) {
    chunks.push({ where: "a tag name", text: tag });

    const [type, ...message] = run(cwd, "for-each-ref", "--format=%(objecttype)%0a%(contents)", `refs/tags/${tag}`).split("\n");

    if (type === "tag") chunks.push({ where: `tag ${tag} message`, text: message.join("\n") });
  }

  for (const sha of shas.slice(0, MAX_COMMITS)) {
    if (Date.now() > deadline) {
      truncated = true;

      break;
    }

    const short = sha.slice(0, 7);

    chunks.push({ where: `commit ${short} message`, text: run(cwd, "log", "-1", "--format=%B", sha) });
    chunks.push(
      ...diffChunks(
        run(cwd, "show", "--format=", "--no-color", "--no-ext-diff", "-U0", "--no-renames", "--first-parent", sha),
        `commit ${short} `,
      ),
    );
  }

  const names = [...carried.names.map(shortName), ...(carried.every ? unpushedBranches(cwd, shas) : [])];

  for (const name of new Set(names)) {
    if (!tags.includes(name)) chunks.push({ where: "a branch name", text: name });
  }

  return { chunks, truncated };
}

/** What the outbound check found for one git action in a command. */
export interface Outbound {
  action: GitAction;
  /** The repo the action was checked in. */
  dir: string;
  findings: Finding[];
  /** More unpushed commits than were scanned. */
  truncated: boolean;
}

/** The scanner could not finish: why, and the repo it was checking. */
export class ScanError extends Error {
  readonly dir: string;

  constructor(message: string, dir: string) {
    super(message);
    this.dir = dir;
  }
}

/** The chunks gitleaks runs on one at a time; above this it runs once on all of them. */
const GITLEAKS_EACH = 50;

function gitleaksFindings(chunks: Chunk[], action: GitAction, priv: Private, deadline: number): Finding[] {
  const text = (c: Chunk) => blankAllowed(c.text, priv.allow);

  if (chunks.length > GITLEAKS_EACH) {
    return gitleaks(chunks.map(text).join("\n")) ? [{ kind: "a secret (gitleaks)", where: `the ${action}` }] : [];
  }

  const found: Finding[] = [];

  for (const chunk of chunks) {
    if (Date.now() > deadline) throw new Error(`the scan took longer than ${budget / 1000} s`);

    const hit = gitleaks(text(chunk));

    if (hit === undefined) return [];

    if (hit) found.push({ kind: "a secret (gitleaks)", where: chunk.line === undefined ? chunk.where : `${chunk.where}:${chunk.line}` });
  }

  return found;
}

/** One git action checked in `dir`. Throws when it cannot finish and found nothing before. */
function checkCall(call: GitCall, dir: string, home: string, deadline: number): Outbound {
  const priv = privateOf(dir, home, ownNames(dir));
  const { chunks, truncated } =
    call.action === "commit" ? { chunks: commitChunks(dir, call, deadline), truncated: false } : pushChunks(dir, call, deadline);
  const findings: Finding[] = [];

  for (const chunk of chunks) {
    if (Date.now() > deadline) {
      if (findings.length > 0) break;

      throw new Error(`the scan took longer than ${budget / 1000} s`);
    }

    findings.push(...scanChunk(chunk, priv));
  }

  try {
    findings.push(...gitleaksFindings(chunks, call.action, priv, deadline));
  } catch (e) {
    // What the scanner already found still stops the command; only a scan with nothing found fails open.
    if (findings.length === 0) throw e;
  }

  const seen = new Set<string>();

  return {
    action: call.action,
    dir,
    findings: findings.filter((f) => !seen.has(f.kind + f.where) && seen.add(f.kind + f.where)),
    truncated,
  };
}

/** The repo's own `host/owner/repo` and `owner/repo`, always fine to publish; none for a repo with no remote or commit yet. */
export function ownNames(dir: string): string[] {
  let id: string;

  try {
    id = repoIdentity(dir).id;
  } catch {
    return [];
  }

  return [id, id.split("/").slice(1).join("/")].filter((s) => s.includes("/"));
}

/**
 * Checks what each `git commit` or `git push` in a shell command would publish, in the repo git acts
 * on. Throws when the scanner itself cannot run or runs out of time: the caller lets the command
 * through, loudly (ADR 0003).
 */
export function checkOutbound(command: string, cwd: string, home: string): Outbound[] {
  const calls = gitActions(command);

  if (calls.length === 0) return [];

  const deadline = Date.now() + budget;
  const out: Outbound[] = [];

  for (const call of calls) {
    const dir = call.dir ? resolve(cwd, call.dir) : cwd;

    try {
      out.push(checkCall(call, dir, home, deadline));
    } catch (e) {
      // What an earlier action found still stops the command; only a command with nothing found fails open.
      if (out.some((o) => o.findings.length > 0)) break;

      throw new ScanError(e instanceof Error ? e.message.split("\n")[0]! : String(e), dir);
    }
  }

  return out;
}
