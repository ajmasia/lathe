import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { recordEvent as recordRepoEvent } from "./config.ts";
import { repoIdentity } from "./identity.ts";
import { stateHome } from "./paths.ts";

/**
 * Appends one event to the log of the repo `cwd` is in, outside the repo (ADR 0002, 0006). Only the
 * CLI writes it. A folder that is not a repo logs to lathe's own state folder.
 */
export function recordEvent(cwd: string, event: Record<string, unknown>): string {
  let id: string | undefined;

  try {
    id = repoIdentity(cwd).id;
  } catch {
    id = undefined;
  }

  if (id) return recordRepoEvent(id, event);

  const dir = join(stateHome(), "lth");
  const file = join(dir, "events.jsonl");

  mkdirSync(dir, { recursive: true, mode: 0o700 });
  appendFileSync(file, JSON.stringify({ at: new Date().toISOString(), ...event }) + "\n", { mode: 0o600 });

  return file;
}
