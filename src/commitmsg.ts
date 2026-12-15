import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { getValue, readRepoConfig } from "./config.ts";
import { gitActions } from "./outbound.ts";
import { repoIdentity } from "./identity.ts";

export interface Limits {
  subjectMax: number;
  bodyMaxLines: number;
}

export const DEFAULT_LIMITS: Limits = { subjectMax: 72, bodyMaxLines: 10 };

/**
 * The message a `git commit` with these words would get, built as git builds it: each `-m` a
 * paragraph, `-F` the file (or stdin), in order. Undefined when git would open an editor or reuse a
 * message, or when the file cannot be read: nothing to check.
 */
export function messageOf(cwd: string, words: string[], stdin?: string): string | undefined {
  const paragraphs: string[] = [];
  let file: string | undefined;

  for (let i = 0; i < words.length; i++) {
    const w = words[i]!;
    const next = words[i + 1];

    if ((w === "-m" || w === "--message" || /^-[a-zA-Z]*m$/.test(w)) && next !== undefined) {
      paragraphs.push(next);
      i++;
    } else if (w.startsWith("--message=")) paragraphs.push(w.slice(10));
    else if (/^-[a-zA-Z]*m./.test(w) && !w.startsWith("--")) paragraphs.push(w.slice(w.indexOf("m") + 1));
    else if ((w === "-F" || w === "--file") && next !== undefined) {
      file = next;
      i++;
    } else if (w.startsWith("--file=")) file = w.slice(7);
    else if (/^-F./.test(w)) file = w.slice(2);
  }

  if (paragraphs.length > 0) return paragraphs.join("\n\n");

  if (file === undefined) return undefined;

  if (file === "-") return stdin;

  try {
    return readFileSync(resolve(cwd, file), "utf8");
  } catch {
    return undefined;
  }
}

/** git's whitespace cleanup: trailing spaces off, runs of blank lines as one, none at either end. */
function cleanup(message: string): string[] {
  const lines = message.split("\n").map((l) => l.trimEnd());
  const out: string[] = [];

  for (const line of lines) if (line !== "" || (out.length > 0 && out.at(-1) !== "")) out.push(line);

  while (out.at(-1) === "") out.pop();

  return out;
}

/** What is wrong with a commit message under these limits, as a sentence; undefined when nothing is. */
export function messageProblem(message: string, limits: Limits): string | undefined {
  const [subject = "", second, ...rest] = cleanup(message);
  const length = [...subject].length;

  if (length > limits.subjectMax) {
    return `The commit subject is ${length} characters, over the limit of ${limits.subjectMax}. Recover: write a shorter subject and put the rest in the body, after a blank line.`;
  }

  if (second !== undefined && second !== "") {
    return "The commit message has no blank line between the subject and the body. Recover: add one, so the subject stays a single line.";
  }

  const lines = rest.filter((l) => l !== "").length;

  if (lines > limits.bodyMaxLines) {
    return `The commit body is ${lines} lines, over the limit of ${limits.bodyMaxLines}. Recover: keep the body brief; the details belong in the pull request.`;
  }

  return undefined;
}

/** A positive whole number from the config, given as text or as a number. */
function positive(raw: unknown, fallback: number): number {
  const text = typeof raw === "number" ? String(raw) : raw;

  return typeof text === "string" && /^[1-9]\d*$/.test(text) ? Number(text) : fallback;
}

/** The repo's limits: `git.subject_max` and `git.body_max_lines`, 72 and 10 by default. */
export function limitsOf(dir: string): Limits {
  try {
    const doc = readRepoConfig(repoIdentity(dir).id);

    return {
      subjectMax: positive(getValue(doc, "git.subject_max"), DEFAULT_LIMITS.subjectMax),
      bodyMaxLines: positive(getValue(doc, "git.body_max_lines"), DEFAULT_LIMITS.bodyMaxLines),
    };
  } catch {
    return DEFAULT_LIMITS;
  }
}

/** The first problem with the message of a `git commit` in a shell command, or undefined. */
export function commitMessageProblem(command: string, cwd: string): string | undefined {
  for (const call of gitActions(command)) {
    if (call.action !== "commit") continue;

    const dir = call.dir ? resolve(cwd, call.dir) : cwd;
    const message = messageOf(dir, call.words, call.message);
    const problem = message === undefined ? undefined : messageProblem(message, limitsOf(dir));

    if (problem) return problem;
  }

  return undefined;
}
