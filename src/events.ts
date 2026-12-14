import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { repoIdentity } from "./identity.ts";
import { repoStateDir, stateHome } from "./paths.ts";

/**
 * Appends one event to the repo's log, `events.jsonl` in its state folder, outside the repo (ADR 0002,
 * 0006). Only the CLI writes it. A folder that is not a repo logs to lathe's own state folder.
 */
export function recordEvent(cwd: string, event: Record<string, unknown>): string {
  let dir: string;

  try {
    dir = repoStateDir(repoIdentity(cwd).id);
  } catch {
    dir = join(stateHome(), "lth");
  }

  mkdirSync(dir, { recursive: true, mode: 0o700 });

  const file = join(dir, "events.jsonl");

  appendFileSync(file, JSON.stringify({ at: new Date().toISOString(), ...event }) + "\n", { mode: 0o600 });

  return file;
}
