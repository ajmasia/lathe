import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { gitRaw } from "./git.ts";
import { repoIdentity } from "./identity.ts";
import { gitleaks, privateOf, scanChunk, type Chunk, type Finding } from "./scanner.ts";

/** Commits more than this many unpushed are scanned up to it, with a warning. */
export const MAX_COMMITS = 500;

export type GitAction = "commit" | "push";

/**
 * Whether a shell command runs `git commit` or `git push`, by its words: a `git` word followed later
 * by `commit` or `push`. No shell parsing (ADR 0003): a command built at run time is not seen.
 */
export function gitActions(command: string): { action: GitAction; words: string[] }[] {
  const out: { action: GitAction; words: string[] }[] = [];

  for (const part of command.split(/&&|\|\||[;|&\n]/)) {
    const words = part.split(/[\s'"`()<>]+/).filter(Boolean);
    let i = 0;

    while (i < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]!)) i++;

    if (words[i] !== "git" && !words[i]?.endsWith("/git")) continue;

    i++;

    while (i < words.length && words[i]!.startsWith("-"))
      i += ["-C", "-c", "--git-dir", "--work-tree", "--namespace"].includes(words[i]!) ? 2 : 1;

    const action = words[i];

    if (action === "commit" || action === "push") out.push({ action, words: words.slice(i + 1) });
  }

  return out;
}

function run(cwd: string, ...args: string[]): string {
  const r = gitRaw(cwd, ...args);

  if (!r.ok) throw new Error(`git ${args[0]} failed: ${r.err.split("\n")[0]}`);

  return r.out;
}

/** The added lines of a diff, each file's run as one chunk at its line in the new file. */
export function diffChunks(diff: string, prefix = ""): Chunk[] {
  const chunks: Chunk[] = [];
  let file = "";
  let line = 0;
  let current: Chunk | undefined;

  const flush = () => {
    if (current && current.text) chunks.push(current);

    current = undefined;
  };

  for (const raw of diff.split("\n")) {
    if (raw.startsWith("+++ ")) {
      flush();
      file = raw.slice(4).replace(/^b\//, "");

      continue;
    }

    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(raw);

    if (hunk) {
      flush();
      line = Number(hunk[1]);

      continue;
    }

    if (raw.startsWith("+")) {
      current ??= { where: prefix + file, line, text: "" };
      current.text += (current.text ? "\n" : "") + raw.slice(1);
      line++;
    } else if (!raw.startsWith("-") && !raw.startsWith("\\")) {
      flush();
      line++;
    }
  }

  flush();

  return chunks;
}

/** The message a commit command carries: its `-m` values and the file `-F` names. */
function messageChunks(cwd: string, words: string[], command: string): Chunk[] {
  const chunks: Chunk[] = [{ where: "the commit command", text: command }];

  for (let i = 0; i < words.length; i++) {
    const w = words[i]!;
    let file: string | undefined;

    if ((w === "-F" || w === "--file") && words[i + 1]) file = words[i + 1];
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

/** What a commit would carry: the staged changes (all tracked changes with -a), and its message. */
export function commitChunks(cwd: string, words: string[], command: string): Chunk[] {
  const all = words.some((w) => w === "--all" || /^-[a-zA-Z]*a[a-zA-Z]*$/.test(w));
  const diff = run(cwd, "diff", all ? "HEAD" : "--cached", "--no-color", "--no-ext-diff", "-U0", "--no-renames");

  return [...diffChunks(diff), ...messageChunks(cwd, words, command)];
}

/** What a push would carry: every commit on a local branch that no remote has, and those branches' names. */
export function pushChunks(cwd: string): { chunks: Chunk[]; truncated: boolean } {
  const shas = run(cwd, "rev-list", `--max-count=${MAX_COMMITS + 1}`, "--branches", "--not", "--remotes")
    .split("\n")
    .filter(Boolean);
  const truncated = shas.length > MAX_COMMITS;
  const chunks: Chunk[] = [];

  for (const sha of shas.slice(0, MAX_COMMITS)) {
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
const GITLEAKS_EACH = 200;

function gitleaksFindings(chunks: Chunk[], action: GitAction): Finding[] {
  if (chunks.length > GITLEAKS_EACH) {
    return gitleaks(chunks.map((c) => c.text).join("\n")) ? [{ kind: "a secret (gitleaks)", where: `the ${action}` }] : [];
  }

  const found: Finding[] = [];

  for (const chunk of chunks) {
    const hit = gitleaks(chunk.text);

    if (hit === undefined) return [];

    if (hit) found.push({ kind: "a secret (gitleaks)", where: chunk.line === undefined ? chunk.where : `${chunk.where}:${chunk.line}` });
  }

  return found;
}

/**
 * Checks what each `git commit` or `git push` in a shell command would publish. Throws when the
 * scanner itself cannot run: the caller lets the command through, loudly (ADR 0003).
 */
export function checkOutbound(command: string, cwd: string, home: string): Outbound[] {
  const actions = gitActions(command);

  if (actions.length === 0) return [];

  const id = repoIdentity(cwd).id;
  const allow = [id, id.split("/").slice(1).join("/")].filter((s) => s.includes("/"));
  const priv = privateOf(cwd, home, allow);
  const out: Outbound[] = [];

  for (const { action, words } of actions) {
    const { chunks, truncated } = action === "commit" ? { chunks: commitChunks(cwd, words, command), truncated: false } : pushChunks(cwd);
    const findings = chunks.flatMap((c) => scanChunk(c, priv));

    findings.push(...gitleaksFindings(chunks, action));
    out.push({ action, findings, truncated });
  }

  return out;
}
