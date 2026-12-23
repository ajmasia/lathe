/** What the forge says of the open tasks' pull requests, for `lth status --wait` (#212): merged, or closed without a merge. */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Forge } from "./contract.ts";
import { repoStateDir } from "./paths.ts";
import type { TaskState } from "./task.ts";

/** How often the forge is asked at most, whatever wait asks: each wait that returns is followed by a new one. */
export const FORGE_EVERY_MS = 60_000;

type Open = { dir: string; task: TaskState };

export interface PullWait {
  reason: "merged" | "closed";
  detail: string;
  key: string;
  pr: { number: string; url: string };
}

/** The last time the forge was asked, and the tasks it did not answer for then. */
interface Asked {
  at: number;
  silent: { issue: string; why: string }[];
}

const askedFile = (repoId: string) => join(repoStateDir(repoId), "forge-asked.json");

function readAsked(repoId: string): Asked {
  try {
    const saved = JSON.parse(readFileSync(askedFile(repoId), "utf8")) as Partial<Asked>;

    return { at: Number(saved.at) || 0, silent: Array.isArray(saved.silent) ? saved.silent : [] };
  } catch {
    return { at: 0, silent: [] };
  }
}

function writeAsked(repoId: string, asked: Asked): void {
  mkdirSync(repoStateDir(repoId), { recursive: true, mode: 0o700 });
  writeFileSync(askedFile(repoId), JSON.stringify(asked, null, 2) + "\n", { mode: 0o600 });
}

/** The tasks whose pull request the user may merge or close at any moment. */
const delivered = (tasks: Open[]) => tasks.filter(({ task }) => ["delivering", "in_review"].includes(task.state) && task.pr !== undefined);

/**
 * Asks the forge about each delivered task's pull request, unless it was asked less than a minute ago, and
 * returns those merged or closed. One it does not answer for is asked again the next time.
 */
export function pullWaits(repoId: string, tasks: Open[], forgeOf: () => Forge): (Open & PullWait)[] {
  const asking = delivered(tasks);
  const before = readAsked(repoId);
  const at = Date.now();

  // A time ahead of now is a clock set back: it holds nothing up.
  if (asking.length === 0 || (before.at <= at && at - before.at < FORGE_EVERY_MS)) return [];

  // Written before asking too: a wait stopped while the forge is slow has asked all the same.
  writeAsked(repoId, { at, silent: before.silent });

  const silent: Asked["silent"] = [];

  const waits = asking.flatMap(({ dir, task }): (Open & PullWait)[] => {
    try {
      const pull = forgeOf().pullRequest(task.branch);

      if (!pull || pull.state === "open") return [];

      const detail =
        pull.state === "merged"
          ? `its pull request #${pull.number} is merged: close the task with lth work close ${task.issue}`
          : `its pull request #${pull.number} was closed without a merge: the task stays open, the user decides`;

      return [{ dir, task, reason: pull.state, detail, key: `${pull.state}:${pull.number}`, pr: { number: pull.number, url: pull.url } }];
    } catch (e) {
      silent.push({ issue: task.issue, why: `at ${new Date().toISOString()}: ${e instanceof Error ? e.message : String(e)}` });

      return [];
    }
  });

  writeAsked(repoId, { at, silent });

  return waits;
}

/** A warning per delivered task the forge did not answer for when it was last asked. */
export function forgeWarnings(repoId: string, tasks: Open[]): string[] {
  const asking = new Set(delivered(tasks).map(({ task }) => task.issue));

  return readAsked(repoId)
    .silent.filter((s) => asking.has(s.issue))
    .map((s) => `task ${s.issue}: the forge did not answer, so whether its pull request is merged is not known (${s.why})`);
}
