import { readFileSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { gitRaw } from "./git.ts";
import { repoIdentity } from "./identity.ts";
import { blankAllowed, gitleaks, privateOf, scanChunk, type Chunk, type Finding, type Private } from "./scanner.ts";

/** Commits more than this many unpushed are scanned up to it, with a warning. */
export const MAX_COMMITS = 200;

/** The scan gives up after this long, well inside the hook's timeout, and the command goes ahead loudly. */
const BUDGET_MS = 6000;

/** Untracked files larger than this are not read when a `git add` comes first. */
const MAX_FILE = 1024 * 1024;

export type GitAction = "commit" | "push";

const SEPARATORS = new Set([";", "&&", "||", "|", "&", "\n", "(", ")"]);

/**
 * A command's words, with quoted text kept whole (quotes dropped, `\"` kept inside double quotes)
 * and the separators `;`, `&&`, `||`, `|`, `&`, parentheses and newlines as words of their own. Not a shell parser (ADR 0003): no expansion, no
 * substitution, no redirection; only enough to tell words apart.
 */
export function commandWords(command: string): string[] {
  const words: string[] = [];
  let word = "";
  let open = false;

  const end = () => {
    if (open) words.push(word);

    word = "";
    open = false;
  };

  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
    const pair = command.slice(i, i + 2);

    if (c === "'") {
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
    } else if (c === "\\" && i + 1 < command.length) {
      word += command[++i];
      open = true;
    } else if (pair === "&&" || pair === "||") {
      end();
      words.push(pair);
      i++;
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
   * yet: the paths it names, every tracked change (`-u`) or everything (`-A`, `.` at the top).
   */
  added?: string[] | "all" | "tracked";
}

/**
 * The `git commit` and `git push` a shell command runs, read from its words: a `git` word at the start
 * of a command (after variable assignments and wrapper words), its global options skipped, `-C` kept.
 * A command built at run time is not seen (ADR 0003).
 */
export function gitActions(command: string): GitCall[] {
  const out: GitCall[] = [];
  const words = commandWords(command);
  let added: GitCall["added"];
  let cd: string | undefined;
  let start = 0;

  while (start < words.length) {
    let stop = start;

    while (stop < words.length && !SEPARATORS.has(words[stop]!)) stop++;

    const part = words.slice(start, stop);

    start = stop + 1;

    let i = 0;

    for (;;) {
      const w = part[i];

      if (w === undefined) break;

      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w) || WRAPPERS.has(w)) i++;
      else if (w.startsWith("-") || /^\d+(\.\d+)?[smhd]?$/.test(w)) i += WRAPPER_VALUES.has(w) ? 2 : 1;
      else break;
    }

    if (part[i] === "cd" && part[i + 1]) cd = within(cd, part[i + 1]!);

    if (part[i] !== "git" && !part[i]?.endsWith("/git")) continue;

    i++;

    let dir: string | undefined;

    while (i < part.length && part[i]!.startsWith("-")) {
      const w = part[i]!;

      if (w === "-C") dir = within(dir, part[i + 1] ?? ".");

      i += ["-C", "-c", "--git-dir", "--work-tree", "--namespace"].includes(w) ? 2 : 1;
    }

    const action = part[i];

    if (action === "add") added = addedBy(part.slice(i + 1), added);

    const where = dir === undefined ? cd : cd === undefined ? dir : within(cd, dir);

    if (action === "commit" || action === "push") out.push({ action, words: part.slice(i + 1), dir: where, added });
  }

  return out;
}

/** `dir` taken from `base`: an absolute `dir` as it is, a relative one joined to `base`. */
const within = (base: string | undefined, dir: string) => (base === undefined || isAbsolute(dir) ? dir : join(base, dir));

/** What a `git add` with these words stages, merged with what earlier adds staged. */
function addedBy(words: string[], before: GitCall["added"]): GitCall["added"] {
  if (before === "all" || words.some((w) => w === "-A" || w === "--all")) return "all";

  const paths = words.filter((w) => !w.startsWith("-"));

  if (paths.length === 0) return words.some((w) => w === "-u" || w === "--update") ? "tracked" : before;

  return [...(Array.isArray(before) ? before : []), ...paths];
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

/** The message a commit command carries: its `-m` values and the file `-F` names. */
function messageChunks(cwd: string, words: string[]): Chunk[] {
  const chunks: Chunk[] = [];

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
function untrackedChunks(cwd: string, paths: string[]): Chunk[] {
  const chunks: Chunk[] = [];
  const top = run(cwd, "rev-parse", "--show-toplevel").trim();
  const listed = run(cwd, "ls-files", "--others", "--exclude-standard", "--full-name", "-z", "--", ...paths);

  for (const file of listed.split("\0").filter(Boolean)) {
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
export function commitChunks(cwd: string, call: GitCall): Chunk[] {
  const head = hasHead(cwd);
  const tracked =
    call.added === "all" || call.added === "tracked" || call.words.some((w) => w === "--all" || /^-[a-zA-Z]*a[a-zA-Z]*$/.test(w));
  const chunks = diffChunks(run(cwd, "diff", tracked && head ? "HEAD" : "--cached", ...diffArgs));

  if (Array.isArray(call.added)) {
    chunks.push(...diffChunks(run(cwd, "diff", ...diffArgs, "--", ...call.added)), ...untrackedChunks(cwd, call.added));
  } else if (call.added === "all") chunks.push(...untrackedChunks(cwd, []));

  return [...chunks, ...messageChunks(cwd, call.words)];
}

/** The local tags a push names or carries (`--tags`, `--follow-tags`, or by name in its words). */
function pushedTags(cwd: string, words: string[]): string[] {
  const tags = run(cwd, "tag", "--list").split("\n").filter(Boolean);

  if (words.some((w) => w === "--tags" || w === "--follow-tags")) return tags;

  const named = new Set(words.flatMap((w) => w.split(":")).map((w) => w.replace(/^\+?refs\/tags\//, "")));

  return tags.filter((t) => named.has(t));
}

/**
 * What a push would carry: every commit no remote has on a local branch, the current HEAD (detached
 * included) or a tag it pushes; the names of those branches and tags, annotated tag messages, and the
 * remote branch names its `src:dst` refspecs give (the first word, the remote, is never one).
 */
export function pushChunks(cwd: string, call: GitCall, deadline: number): { chunks: Chunk[]; truncated: boolean } {
  const tags = pushedTags(cwd, call.words);
  const starts = [...(hasHead(cwd) ? ["HEAD"] : []), "--branches", ...tags.map((t) => `refs/tags/${t}`)];
  const shas = run(cwd, "rev-list", `--max-count=${MAX_COMMITS + 1}`, ...starts, "--not", "--remotes")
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

  const tips = new Set(shas);
  const refs = run(cwd, "for-each-ref", "--format=%(objectname) %(refname:short)", "refs/heads").split("\n").filter(Boolean);
  const current = gitRaw(cwd, "symbolic-ref", "--quiet", "--short", "HEAD").out.trim();

  for (const ref of refs) {
    const [sha, name] = [ref.slice(0, ref.indexOf(" ")), ref.slice(ref.indexOf(" ") + 1)];

    if (tips.has(sha) || name === current) chunks.push({ where: "a branch name", text: name });
  }

  const refspecs = call.words.filter((w) => !w.startsWith("-")).slice(1);

  for (const w of refspecs) {
    const colon = w.indexOf(":");

    if (colon >= 0) chunks.push({ where: "a branch name", text: w.slice(colon + 1).replace(/^refs\/(heads|tags)\//, "") });
  }

  return { chunks, truncated };
}

/** What the outbound check found for one git action in a command. */
export interface Outbound {
  action: GitAction;
  findings: Finding[];
  /** More unpushed commits than were scanned. */
  truncated: boolean;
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
    if (Date.now() > deadline) throw new Error(`the scan took longer than ${BUDGET_MS / 1000} s`);

    const hit = gitleaks(text(chunk));

    if (hit === undefined) return [];

    if (hit) found.push({ kind: "a secret (gitleaks)", where: chunk.line === undefined ? chunk.where : `${chunk.where}:${chunk.line}` });
  }

  return found;
}

/** The repo's own `host/owner/repo` and `owner/repo`, always fine to publish; none for a repo with no remote or commit yet. */
function ownNames(dir: string): string[] {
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

  const deadline = Date.now() + BUDGET_MS;
  const out: Outbound[] = [];

  for (const call of calls) {
    const dir = call.dir ? resolve(cwd, call.dir) : cwd;
    const allow = ownNames(dir);
    const priv = privateOf(dir, home, allow);
    const { chunks, truncated } =
      call.action === "commit" ? { chunks: commitChunks(dir, call), truncated: false } : pushChunks(dir, call, deadline);
    const findings = chunks.flatMap((c) => scanChunk(c, priv));

    try {
      findings.push(...gitleaksFindings(chunks, call.action, priv, deadline));
    } catch (e) {
      // What the scanner already found still stops the command; only a scan with nothing found fails open.
      if (findings.length === 0) throw e;
    }

    const seen = new Set<string>();

    out.push({
      action: call.action,
      findings: findings.filter((f) => !seen.has(f.kind + f.where) && seen.add(f.kind + f.where)),
      truncated,
    });
  }

  return out;
}
