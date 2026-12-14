import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parse, stringify } from "yaml";
import { LthError } from "./output.ts";
import { repoConfigFile, repoStateDir } from "./paths.ts";

type Tree = { [key: string]: unknown };

const FORBIDDEN = new Set(["__proto__", "constructor", "prototype"]);

/** A dotted key split into safe segments; refuses empty segments and prototype names. */
export function keyPath(key: string): string[] {
  const parts = key.split(".");
  if (key === "" || parts.some((p) => p === "" || FORBIDDEN.has(p))) {
    throw new LthError(`invalid key: ${JSON.stringify(key)}`, "use dotted names of letters, digits, - and _, such as tracker.kind");
  }
  return parts;
}

export function readRepoConfig(id: string): Tree {
  const file = repoConfigFile(id);
  if (!existsSync(file)) return {};
  const value: unknown = parse(readFileSync(file, "utf8"));
  if (value === null || value === undefined) return {};
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new LthError(`${file} is not a mapping`, "fix or remove the file, then run lth again");
  }
  return value as Tree;
}

export function getValue(tree: Tree, key: string): unknown {
  let node: unknown = tree;
  for (const part of keyPath(key)) {
    if (node === null || typeof node !== "object" || !Object.hasOwn(node, part)) return undefined;
    node = (node as Tree)[part];
  }
  return node;
}

export function setValue(tree: Tree, key: string, value: unknown): Tree {
  const parts = keyPath(key);
  let node = tree;
  for (const part of parts.slice(0, -1)) {
    const next = Object.hasOwn(node, part) ? node[part] : undefined;
    if (next === null || typeof next !== "object" || Array.isArray(next)) node[part] = {};
    node = node[part] as Tree;
  }
  node[parts.at(-1)!] = value;
  return tree;
}

/** Writes the repo's config atomically, outside the repo (ADR 0002). */
export function writeRepoConfig(id: string, tree: Tree): string {
  const file = repoConfigFile(id);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, stringify(tree), { mode: 0o600 });
  renameSync(tmp, file);
  return file;
}

/** Appends one event to the repo's log in the state directory. */
export function recordEvent(id: string, event: Record<string, unknown>): string {
  const dir = repoStateDir(id);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, "events.jsonl");
  appendFileSync(file, JSON.stringify({ at: new Date().toISOString(), ...event }) + "\n", { mode: 0o600 });
  return file;
}
