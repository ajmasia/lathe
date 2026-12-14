import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Document, isMap, parseDocument } from "yaml";
import { LthError } from "./output.ts";
import { repoConfigFile, repoStateDir } from "./paths.ts";

const FORBIDDEN = new Set(["__proto__", "constructor", "prototype"]);

/** A dotted key split into safe segments; refuses empty segments and prototype names. */
export function keyPath(key: string): string[] {
  const parts = key.split(".");
  if (key === "" || parts.some((p) => p === "" || FORBIDDEN.has(p))) {
    throw new LthError(`invalid key: ${JSON.stringify(key)}`, "use dotted names of letters, digits, - and _, such as tracker.kind");
  }
  return parts;
}

/**
 * The repo's config as a YAML document, kept as written: comments stay, and every scalar is text
 * (the failsafe schema), so `0123`, `1.10` or `false` never change meaning on the way through.
 */
export function readRepoConfig(id: string): Document {
  const file = repoConfigFile(id);
  if (!existsSync(file)) return new Document({}, { schema: "failsafe" });
  const doc = parseDocument(readFileSync(file, "utf8"), { schema: "failsafe" });
  const fix = "fix or remove the file, then run lth again";
  if (doc.errors.length > 0) throw new LthError(`${file} is not valid YAML: ${doc.errors[0]!.message.split("\n")[0]}`, fix);
  if (doc.contents === null) return new Document({}, { schema: "failsafe" });
  if (!isMap(doc.contents)) throw new LthError(`${file} is not a mapping`, fix);
  return doc;
}

export function getValue(doc: Document, key: string): unknown {
  const value: unknown = doc.getIn(keyPath(key));
  // A mapping or list comes back as a node: give it as plain data.
  return value !== null && typeof value === "object" && "toJSON" in value ? (value as { toJSON(): unknown }).toJSON() : value;
}

export function setValue(doc: Document, key: string, value: string): Document {
  const parts = keyPath(key);
  // Replace a scalar met on the way by a mapping, so a.b can be set where a was text.
  for (let i = 1; i < parts.length; i++) {
    const at = doc.getIn(parts.slice(0, i), true);
    if (at !== undefined && !isMap(at)) doc.setIn(parts.slice(0, i), doc.createNode({}));
  }
  doc.setIn(parts, value);
  return doc;
}

/** Writes the repo's config atomically, outside the repo (ADR 0002). */
export function writeRepoConfig(id: string, doc: Document): string {
  const file = repoConfigFile(id);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, doc.toString(), { mode: 0o600 });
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
