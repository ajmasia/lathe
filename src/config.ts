import {
  appendFileSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { Document, isAlias, isMap, isScalar, parseDocument } from "yaml";
import { LthError } from "./output.ts";
import { repoStateDir } from "./paths.ts";
import { repoConfigFile, userConfigFile } from "./settings.ts";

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
  return readConfigFile(repoConfigFile(id));
}

/** This machine's settings (ADR 0002: outside every repo), read as the repo's config is. */
export function readUserConfig(): Document {
  return readConfigFile(userConfigFile());
}

function readConfigFile(file: string): Document {
  if (!existsSync(file)) return new Document({}, { schema: "failsafe" });

  const fix = "fix or remove the file, then run lth again";
  let text: string;

  try {
    text = readFileSync(file, "utf8");
  } catch (e) {
    throw new LthError(`cannot read ${file}: ${(e as NodeJS.ErrnoException).code ?? String(e)}`, fix);
  }

  return parseConfig(text, file, fix);
}

/** Settings from their text, as lathe reads any: every scalar as text. `what` and `fix` name them in an error. */
export function parseConfig(text: string, what: string, fix: string): Document {
  const doc: Document = parseDocument(text, { schema: "failsafe" });

  if (doc.errors.length > 0) throw new LthError(`${what} is not valid YAML: ${doc.errors[0]!.message.split("\n")[0]}`, fix);

  // A file of comments only keeps them: the document gets an empty mapping, not a new document.
  if (doc.contents === null) doc.contents = doc.createNode({});

  if (!isMap(doc.contents)) throw new LthError(`${what} is not a mapping`, fix);

  // An alias with no anchor is no parse error, and fails only once read: a glob left unquoted (`**/auth/**`) is one.
  try {
    doc.toJS();
  } catch (e) {
    throw new LthError(
      `${what} cannot be read: ${e instanceof Error ? e.message.split("\n")[0] : String(e)}`,
      `quote a value that starts with *, such as "**/auth/**"; ${fix}`,
    );
  }

  return doc;
}

/** The value at a dotted key, as plain data with aliases resolved. */
export function getValue(doc: Document, key: string): unknown {
  let node: unknown = doc.toJS();

  for (const part of keyPath(key)) {
    if (node === null || typeof node !== "object" || Array.isArray(node) || !Object.hasOwn(node, part)) return undefined;

    node = (node as Record<string, unknown>)[part];
  }

  return node;
}

export function setValue(doc: Document, key: string, value: string): Document {
  const parts = keyPath(key);

  // A scalar met on the way becomes a mapping, so a.b can be set where a was text; a list is refused.
  for (let i = 1; i < parts.length; i++) {
    const at = doc.getIn(parts.slice(0, i), true);

    if (at === undefined || isMap(at)) continue;

    if (isAlias(at)) {
      const where = parts.slice(0, i).join(".");

      throw new LthError(
        `${where} is a YAML alias`,
        `edit ${where} in the file by hand: a change through an alias would change its anchor too`,
      );
    }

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
  return writeConfigFile(repoConfigFile(id), doc);
}

function writeConfigFile(file: string, doc: Document, mode = 0o600): string {
  return onDisk(file, () => {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });

    const target = existsSync(file) && lstatSync(file).isSymbolicLink() ? realpathSync(file) : file;
    const tmp = `${target}.${process.pid}.tmp`;

    writeFileSync(tmp, doc.toString(), { mode });
    renameSync(tmp, target);

    return file;
  });
}

const sleep = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * Reads, changes and writes the repo's config under a lock, so parallel calls (tasks in several
 * worktrees of one repo) never lose each other's keys. A lock older than 30 s is taken as stale.
 */
export function updateRepoConfig(id: string, change: (doc: Document) => void): string {
  return updateConfigFile(repoConfigFile(id), change);
}

/** This machine's settings, changed under the same lock as a repo's. */
export function updateUserConfig(change: (doc: Document) => void): string {
  return updateConfigFile(userConfigFile(), change);
}

/** Changes a settings file under its lock; `mode` is the file's own, for one that others read too. */
export function updateConfigFile(file: string, change: (doc: Document) => void, mode?: number): string {
  const lock = `${file}.lock`;

  onDisk(file, () => mkdirSync(dirname(file), { recursive: true, mode: 0o700 }));

  const deadline = Date.now() + 10_000;
  let fd: number | undefined;

  while (fd === undefined) {
    try {
      fd = openSync(lock, "wx", 0o600);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST")
        onDisk(lock, () => {
          throw e;
        });

      try {
        if (Date.now() - statSync(lock).mtimeMs > 30_000) rmSync(lock, { force: true });
      } catch {
        // The lock went away between the two calls: try again.
      }

      if (Date.now() > deadline)
        throw new LthError(`${lock} is held by another lth`, "wait for the other lth to finish, or remove the lock if none is running");

      sleep(10 + Math.random() * 20);
    }
  }

  try {
    const doc = readConfigFile(file);

    change(doc);

    return writeConfigFile(file, doc, mode);
  } finally {
    closeSync(fd);
    rmSync(lock, { force: true });
  }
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
