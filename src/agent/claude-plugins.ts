/**
 * Claude Code plugins whose skills cover the same steps as lathe's (#296): with one enabled, a plain request may load
 * its skill instead of lathe's. `lth doctor` warns of it, and never fails on it.
 */
import type { Status } from "./adapter.ts";

type Json = Record<string, unknown>;

/** ai-rig, from any marketplace: its grill, build and deliver are lathe's steps. */
const OVERLAPS = /^ai-rig@/;

/** Whether the user settings `read` gives enable a plugin that overlaps lathe; unreadable settings enable nothing. */
export function pluginOverlap(read: () => Json): Status {
  let enabled: unknown;

  try {
    enabled = read().enabledPlugins;
  } catch {
    enabled = undefined;
  }

  const on =
    enabled && typeof enabled === "object" && !Array.isArray(enabled)
      ? Object.entries(enabled)
          .filter(([name, value]) => OVERLAPS.test(name) && value === true)
          .map(([name]) => name)
      : [];

  if (on.length === 0) return { ok: true, detail: "no enabled plugin has skills for lathe's steps" };

  return {
    ok: false,
    detail:
      `${on.join(", ")} is enabled: its skills cover the same steps as lathe's (grill, build, deliver), so a request may ` +
      `load the wrong one; disable it with /plugin in Claude Code, or set "${on[0]}": false under enabledPlugins in its settings`,
  };
}
