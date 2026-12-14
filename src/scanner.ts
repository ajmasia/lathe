import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { hostname, userInfo } from "node:os";
import { join } from "node:path";
import { configHome } from "./paths.ts";

/** A piece of text that would leave, and where it comes from (a file and line, a commit message, a branch name). */
export interface Chunk {
  where: string;
  text: string;
  /** The line number of the chunk's first line, when it comes from a file. */
  line?: number;
}

/** What was found and where; never the value itself. */
export interface Finding {
  kind: string;
  where: string;
}

/** What the scanner looks for besides secrets: the user's identity, their home and their own words. */
export interface Private {
  identity: string[];
  homes: string[];
  words: string[];
  /** Literal strings that are fine to publish (the repo's own owner/name, a name in a licence). */
  allow: string[];
}

const SECRETS: { kind: string; pattern: RegExp }[] = [
  { kind: "a private key", pattern: /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----/ },
  { kind: "an AWS access key", pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { kind: "a GitHub token", pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{60,})\b/ },
  { kind: "a GitLab token", pattern: /\bglpat-[A-Za-z0-9_-]{20,}\b/ },
  { kind: "a Slack token", pattern: /\bxox[abposr]-[A-Za-z0-9-]{10,}\b/ },
  { kind: "a Google API key", pattern: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { kind: "a Stripe key", pattern: /\b(?:sk|rk)_live_[0-9A-Za-z]{20,}\b/ },
  { kind: "an Anthropic or OpenAI key", pattern: /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{32,}\b/ },
  { kind: "a JSON web token", pattern: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/ },
];

/**
 * A literal value given to a name that says it is secret: quoted (`api_key = "…"`, `token: '…'`), or
 * bare (`PASSWORD: …`, `export API_KEY=…`, `TOKEN=… # prod`) when it ends the word, has letters and
 * digits, and is not followed by a call. Code that reads a value from elsewhere is not one.
 */
const NAMES = "(?:secret|token|passw(?:or)?d|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret|auth[_-]?token)";

const ASSIGNED = [
  new RegExp(`${NAMES}[a-z0-9_-]*["']?\\s*[:=]\\s*["']([A-Za-z0-9+/_.=-]{16,})["']`, "gi"),
  new RegExp(`${NAMES}[a-z0-9_-]*\\s*[:=]\\s*([A-Za-z0-9+/_=-]{16,})(?=[\\s,;#]|$)`, "gim"),
];

/** Shannon entropy in bits per character. */
export function entropy(s: string): number {
  const counts = new Map<string, number>();

  for (const c of s) counts.set(c, (counts.get(c) ?? 0) + 1);

  let bits = 0;

  for (const n of counts.values()) bits -= (n / s.length) * Math.log2(n / s.length);

  return bits;
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Matches `word` as a whole word, case ignored; a space in it also matches `-`, `_` or `.` (`Jane Roe` in `jane-roe`). */
const wordPattern = (word: string) => new RegExp(`(?<![\\p{L}\\p{N}])${escape(word).replace(/\s+/g, "[\\s._-]+")}(?![\\p{L}\\p{N}])`, "iu");

function lineOf(chunk: Chunk, index: number): string {
  if (chunk.line === undefined) return chunk.where;

  const line = chunk.line + (chunk.text.slice(0, index).match(/\n/g)?.length ?? 0);

  return `${chunk.where}:${line}`;
}

const compiledFor = new WeakMap<Private, { homes: RegExp[]; identity: RegExp[]; words: RegExp[] }>();

/** The patterns for one set of private strings, built once however many chunks are scanned. */
function patternsOf(priv: Private): { homes: RegExp[]; identity: RegExp[]; words: RegExp[] } {
  let compiled = compiledFor.get(priv);

  if (!compiled) {
    compiled = {
      homes: priv.homes.map((home) => new RegExp(`${escape(home)}(?=/|\\b)`, "g")),
      identity: priv.identity.map(wordPattern),
      words: priv.words.map(wordPattern),
    };
    compiledFor.set(priv, compiled);
  }

  return compiled;
}

/** The text with every allowed string, case ignored, replaced by as many spaces. */
export function blankAllowed(text: string, allow: string[]): string {
  let out = text;

  for (const allowed of allow) {
    if (allowed) out = out.replace(new RegExp(escape(allowed), "gi"), (m) => " ".repeat(m.length));
  }

  return out;
}

/** The first finding of each kind in a chunk; allowed strings are blanked first, keeping lengths. */
export function scanChunk(chunk: Chunk, priv: Private): Finding[] {
  let text = blankAllowed(chunk.text, priv.allow);

  const found: Finding[] = [];

  const add = (kind: string, index: number) => {
    if (!found.some((f) => f.kind === kind)) found.push({ kind, where: lineOf(chunk, index) });
  };

  for (const { kind, pattern } of SECRETS) {
    const m = pattern.exec(text);

    if (m) add(kind, m.index);
  }

  for (const pattern of ASSIGNED) {
    for (const m of text.matchAll(pattern)) {
      if (entropy(m[1]!) >= 3.5 && /\d/.test(m[1]!) && /[a-z]/i.test(m[1]!)) {
        add("a secret-looking value", m.index);

        break;
      }
    }
  }

  const compiled = patternsOf(priv);

  for (const pattern of compiled.homes) {
    pattern.lastIndex = 0;

    const m = pattern.exec(text);

    if (m) add("a home path", m.index);

    text = text.replace(pattern, (s) => " ".repeat(s.length));
  }

  for (const pattern of compiled.identity) {
    const m = pattern.exec(text);

    if (m) add("the user's identity", m.index);
  }

  for (const pattern of compiled.words) {
    const m = pattern.exec(text);

    if (m) add("a word from the user's list", m.index);
  }

  return found;
}

/** Lines of a file, without blanks and `#` comments. */
function listFile(file: string): string[] {
  try {
    return readFileSync(file, "utf8")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l !== "" && !l.startsWith("#"));
  } catch {
    return [];
  }
}

/** Where the user keeps their words and allowed strings: outside any repo. */
export const scannerDir = (env: NodeJS.ProcessEnv = process.env) => join(configHome(env), "lth", "scanner");

/** The user's identity, home and lists, as this machine knows them; strings shorter than 3 characters are left out. */
export function privateOf(cwd: string, home: string, allow: string[] = []): Private {
  const git = (key: string) => spawnSync("git", ["config", "--get", key], { cwd, encoding: "utf8" }).stdout?.trim() ?? "";
  const user = userInfo().username;
  const identity = [git("user.name"), git("user.email"), user, hostname()].filter((s) => s.length >= 3);
  const homes = [...new Set([home, `/home/${user}`, `/Users/${user}`])];
  const dir = scannerDir();

  return {
    identity: [...new Set(identity)],
    homes,
    words: listFile(join(dir, "words")),
    allow: [...listFile(join(dir, "allow")), ...allow],
  };
}

/** gitleaks on the text, when it is installed; undefined when it is not. Throws when it fails to run. */
export function gitleaks(text: string): boolean | undefined {
  const r = spawnSync("gitleaks", ["stdin", "--no-banner", "--redact", "--exit-code", "3"], {
    input: text,
    encoding: "utf8",
    timeout: 3000,
  });

  if (r.error && (r.error as NodeJS.ErrnoException).code === "ENOENT") return undefined;

  if (r.error) throw r.error;

  if (r.status === 3) return true;

  if (r.status === 0) return false;

  throw new Error(`gitleaks exited with ${r.status}`);
}
