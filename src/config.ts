import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Document, isMap, isScalar, parseDocument } from "yaml";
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
  const fix = "fix or remove the file, then run lth again";
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (e) {
    throw new LthError(`cannot read ${file}: ${(e as NodeJS.ErrnoException).code ?? String(e)}`, fix);
  }
  const doc: Document = parseDocument(text, { schema: "failsafe" });
  if (doc.errors.length > 0) throw new LthError(`${file} is not valid YAML: ${doc.errors[0]!.message.split("\n")[0]}`, fix);
  // A file of comments only keeps them: the document gets an empty mapping, not a new document.
  if (doc.contents === null) doc.contents = doc.createNode({});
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
  // A scalar met on the way becomes a mapping, so a.b can be set where a was text; a list is refused.
  for (let i = 1; i < parts.length; i++) {
    const at = doc.getIn(parts.slice(0, i), true);
    if (at === undefined || isMap(at)) continue;
    if (isScalar(at)) {
      doc.setIn(parts.slice(0, i), doc.createNode({}));
      continue;
    }
    const where = parts.slice(0, i).join(".");
    throw new LthError(`${where} is a list, not a mapping`, `edit ${where} in the file by hand, or set a key that does not go through it`);
  }
  doc.setIn(parts, value);
  return doc;
}

/** Runs a file operation, turning its error into one with a hint. */
function onDisk<T>(what: string, run: () => T): T {
  try {
    return run();
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code ?? String(e);
    throw new LthError(`cannot write ${what}: ${code}`, "check that the directory exists, is writable and has space, then run lth again");
  }
}

/**
 * Writes the repo's config atomically, outside the repo (ADR 0002). A symlinked file is written
 * through to its target (a config kept in a dotfiles repo stays a link).
 */
export function writeRepoConfig(id: string, doc: Document): string {
  const file = repoConfigFile(id);
  return onDisk(file, () => {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const target = existsSync(file) && lstatSync(file).isSymbolicLink() ? realpathSync(file) : file;
    const tmp = `${target}.${process.pid}.tmp`;
    writeFileSync(tmp, doc.toString(), { mode: 0o600 });
    renameSync(tmp, target);
    return file;
  });
}

/** Appends one event to the repo's log in the state directory. */
export function recordEvent(id: string, event: Record<string, unknown>): string {
  const dir = repoStateDir(id);
  const file = join(dir, "events.jsonl");
  return onDisk(file, () => {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    appendFileSync(file, JSON.stringify({ at: new Date().toISOString(), ...event }) + "\n", { mode: 0o600 });
    return file;
  });
}
