import { accessSync, constants, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { compactWindow, holdPolicy } from "./compact.ts";
import { adapterFor } from "./agent/index.ts";
import { captureNote } from "./capture.ts";
import { approvals, describeApprovals } from "./approvals.ts";
import { readRepoConfig } from "./config.ts";
import { git } from "./git.ts";
import { allowNote } from "./guard-allow.ts";
import { repoIdentity } from "./identity.ts";
import { labelsNote } from "./labels.ts";
import { launcherNote } from "./launcher.ts";
import { LthError } from "./output.ts";
import { configHome, runtimesDir } from "./paths.ts";
import { sharedNote, sharedReady } from "./shared-command.ts";
import { hasRepoConfig, oldFolder, repoConfigFile, SettingsError, settingsProblem } from "./settings.ts";
import { sensitiveOf } from "./risk.ts";
import { instructionsNote } from "./setup-instructions.ts";
import { installedRecord, runtimeNote } from "./runtime.ts";
import { trackerFor } from "./trackers/index.ts";
import { sessionNote } from "./worktree.ts";

export interface Check {
  name: string;
  ok: boolean;
  detail: string;
}

/** Whether lathe itself can run here. */
export function health(): Check[] {
  const major = Number(process.versions.node.split(".")[0]);
  const gitVersion = git(process.cwd(), "--version");
  let writable = true;
  let dir: string;

  try {
    dir = configHome();
    mkdirSync(dir, { recursive: true });
    accessSync(dir, constants.W_OK);
  } catch (e) {
    dir = e instanceof LthError ? `${e.message}: ${e.hint}` : "the config directory";
    writable = false;
  }

  return [
    { name: "node", ok: major >= 24, detail: `Node ${process.versions.node}${major >= 24 ? "" : ": lathe needs 24 or later"}` },
    { name: "git", ok: gitVersion.ok, detail: gitVersion.ok ? gitVersion.out : "git not found on PATH" },
    { name: "config directory", ok: writable, detail: writable ? dir : `${dir} is not writable` },
  ];
}

/** The read hook and the git guard in it, as readiness: lathe works without them, but must not work unguarded. */
function hookChecks(cwd: string, configured: boolean): Check[] {
  const adapter = adapterFor();
  const unsettled = configured ? undefined : settingsProblem();
  const none = unsettled
    ? `whether this repo has a lathe config cannot be read yet: ${unsettled.hint}`
    : "it holds only in a repo with a lathe config: set this one up with lth config set";
  // Asked where there is no config, the hook would let everything through: that says nothing of the copy it runs.
  const guard = configured ? adapter.gitGuardStatus(cwd) : { ok: false, detail: none };

  return [
    { name: "read hook", ...adapter.hookStatus(cwd) },
    { name: "git guard", ...guard },
  ];
}

/** What doctor tells without failing on it: whether a network sandbox contains the agent, whether the settings folder before this one can be removed, which credential files the user lets the agent read, what the team's shared settings hold that is not in use, the commit the hook runs, which lth is on PATH, how task sessions run, whether another harness's skills overlap lathe's, whether Playwright is here for screenshots, whether the repo has instructions for agents, and the labels the tracker lacks. */
export function notes(cwd: string): Check[] {
  const sandbox = adapterFor().sandboxStatus(cwd);

  return [
    { name: "network sandbox", ok: sandbox.ok, detail: sandbox.detail },
    settingsNote(),
    allowNote(),
    ...sharedNote(cwd),
    riskNote(cwd),
    runtimeNote(),
    launcherNote(),
    sessionNote(),
    { name: "session start", ...adapterFor().sessionStartStatus(cwd) },
    { name: "overlapping skills", ...adapterFor().overlapStatus() },
    compactionNote(cwd),
    captureNote(),
    instructionsNote(cwd),
    labelsNote(() => trackerFor(cwd)),
  ];
}

/** Whether an installed copy of lathe, the one the hooks run, still reads its settings from the old folder. */
function olderInstalled(): boolean {
  const { current } = installedRecord();
  const copy = current && join(runtimesDir(), current, "src");

  return copy !== undefined && existsSync(join(copy, "cli.ts")) && !existsSync(join(copy, "settings.ts"));
}

/** Whether the settings folder lathe used before can be removed (ADR 0044): lathe never does it. */
function settingsNote(): Check {
  const name = "settings folder";
  let old;

  try {
    old = oldFolder();
  } catch (e) {
    return { name, ok: false, detail: e instanceof LthError ? `${e.message}: ${e.hint}` : e instanceof Error ? e.message : String(e) };
  }

  if (!old) return { name, ok: true, detail: "lathe keeps its settings in lathe/ under the config directory, and nowhere else" };

  const { from, to } = old;

  if (old.same) return { name, ok: true, detail: `${from} and ${to} are the same folder: keep it` };

  if (old.linked.length > 0)
    return {
      name,
      ok: false,
      detail: `keep ${from}: in ${to}, ${old.linked.join(", ")} leads into it; put a copy there in place of the link`,
    };

  if (olderInstalled())
    return { name, ok: false, detail: `keep ${from} for now: the installed lathe still reads it; run lth install from this version first` };

  if (old.changed.length > 0)
    return {
      name,
      ok: false,
      detail: `changed in ${from} after lathe copied it, and not read from there: ${old.changed.join(", ")}; carry what you need to ${to}, then remove ${from}`,
    };

  const other = old.other.length > 0 ? `; it also holds what lathe does not use, so look at it first: ${old.other.join(", ")}` : "";

  return { name, ok: true, detail: `lathe no longer reads ${from}: you can remove it${other}` };
}

/** Whether the repo names its sensitive paths, `risk.tier2`: without them no change is tier 2, and none gets the security lens. */
function riskNote(cwd: string): Check {
  let sensitive: string[];

  try {
    sensitive = sensitiveOf(cwd);
  } catch (e) {
    if (e instanceof LthError) return { name: "risk tiers", ok: false, detail: `${e.message}: ${e.hint}` };

    throw e;
  }

  if (sensitive.length === 0) {
    return {
      name: "risk tiers",
      ok: false,
      detail:
        "no risk.tier2 set: no change is tier 2, so none gets the security lens; name the sensitive paths with lth config set risk.tier2 <globs>",
    };
  }

  return { name: "risk tiers", ok: true, detail: `tier 2 (code and security lenses): ${sensitive.join(", ")}` };
}

/** How to make a repo ready: the settings folders first when they disagree, since lth config set is refused until then. */
export const readinessHint = (): string =>
  settingsProblem()?.hint ??
  "fix the failed readiness checks (set the repo up with lth config set, install the read hook with lth install)";

/** Whether the repo in `cwd` is ready for lathe to work in. */
export function readiness(cwd: string): Check[] {
  let identity;

  try {
    identity = repoIdentity(cwd);
  } catch (e) {
    if (e instanceof LthError) return [{ name: "repository", ok: false, detail: e.message }, ...hookChecks(cwd, false)];

    throw e;
  }

  const repo = { name: "repository", ok: true, detail: `${identity.id} (from ${identity.source})` };
  let file: string;

  try {
    file = repoConfigFile(identity.id);
  } catch (e) {
    // While the settings folders disagree the guard still holds in a repo either of them configures.
    if (e instanceof LthError)
      return [
        repo,
        { name: "repo config", ok: false, detail: `${e.message}: ${e.hint}` },
        ...hookChecks(cwd, e instanceof SettingsError && hasRepoConfig(identity.id)),
      ];

    throw e;
  }

  if (!existsSync(file)) {
    const shared = sharedReady(cwd);

    if (shared) return [repo, shared, approvalsCheck(cwd), ...hookChecks(cwd, true)];

    return [
      repo,
      { name: "repo config", ok: false, detail: "no config for this repo yet" },
      approvalsCheck(cwd),
      ...hookChecks(cwd, false),
    ];
  }

  try {
    readRepoConfig(identity.id);
  } catch (e) {
    if (e instanceof LthError)
      return [repo, { name: "repo config", ok: false, detail: `${e.message}: ${e.hint}` }, ...hookChecks(cwd, true)];

    throw e;
  }

  return [repo, { name: "repo config", ok: true, detail: file }, approvalsCheck(cwd), ...hookChecks(cwd, true)];
}

/** Which approval policy the repo uses (ADR 0023); a value lathe cannot use is not ready. */
function approvalsCheck(cwd: string): Check {
  try {
    return { name: "approvals", ok: true, detail: describeApprovals(approvals(cwd)) };
  } catch (e) {
    if (e instanceof LthError) return { name: "approvals", ok: false, detail: `${e.message}: ${e.hint}` };

    throw e;
  }
}

/** Whether an automatic compaction can be held mid-task (#242): the hooks running, and a window set. */
function compactionNote(cwd: string): Check {
  const name = "compaction hold";
  let window: number | undefined;
  let policy;

  try {
    window = compactWindow();
    policy = holdPolicy(cwd);
  } catch (e) {
    return { name, ok: false, detail: e instanceof Error ? e.message : String(e) };
  }

  const hooks = adapterFor().compactStatus(cwd, window);

  if (!hooks.ok) return { name, ...hooks };

  if (window === undefined || policy.holdMax === 0)
    return {
      name,
      ok: false,
      detail:
        "nothing is held mid-task without both compact.window and compact.hold_max above it (lth config --user set compact.window <tokens>, then lth install)",
    };

  if (policy.mode === "auto") return { name, ok: true, detail: "compact.mid_task is auto: an automatic compaction mid-task goes ahead" };

  return {
    name,
    ok: true,
    detail: `an automatic compaction mid-task is held (${policy.mode}) up to ${policy.holdMax} tokens: keep that below the model's context limit, where a held compaction fails the request`,
  };
}
