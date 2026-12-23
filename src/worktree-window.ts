import { spawnSync } from "node:child_process";
import { inFolder } from "./worktree-proc.ts";

/** The task's tmux windows: named `lth-<issue>`, with any of their panes in its worktree; none when tmux does not answer. */
export const taskWindows = (issue: string, worktree: string): string[] => windowsOf(issue, worktree) ?? [];

/** As `taskWindows`, but undefined when tmux does not answer: no window found is not the same as no window (#210). */
export function windowsOf(issue: string, worktree: string): string[] | undefined {
  const list = spawnSync("tmux", ["list-panes", "-a", "-F", "#{window_id}\t#{window_name}\t#{pane_current_path}"], {
    encoding: "utf8",
  });

  // No server running: no window can be open. Any other failure says nothing about the window.
  if (list.status !== 0 && /no server running|error connecting to .*\(No such file or directory\)/.test(list.stderr ?? "")) return [];

  if (list.status !== 0 || typeof list.stdout !== "string") return undefined;

  const ids = list.stdout
    .split("\n")
    .map((l) => l.split("\t"))
    .filter(([id, name, path]) => id && name === `lth-${issue}` && path && inFolder(path, worktree))
    .map(([id]) => id!);

  return [...new Set(ids)];
}

/**
 * Closes the tmux window `lth-<issue>` of the tmux server lth talks to, when its folder is still the
 * task's worktree. A window renamed, moved to another folder or on another server is left alone, and
 * so is the window lth itself runs in.
 */
export function closeWindow(issue: string, worktree: string): "closed" | "none" | "left: lth runs in it" {
  const mine = taskWindows(issue, worktree);

  if (mine.length === 0) return "none";

  const own = process.env.TMUX_PANE
    ? spawnSync("tmux", ["display-message", "-p", "-t", process.env.TMUX_PANE, "#{window_id}"], { encoding: "utf8" }).stdout?.trim()
    : undefined;

  if (mine.includes(own ?? "")) return "left: lth runs in it";

  for (const id of mine) spawnSync("tmux", ["kill-window", "-t", id]);

  return "closed";
}
