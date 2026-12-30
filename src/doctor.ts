import { accessSync, constants, existsSync, mkdirSync } from "node:fs";
import { compactWindow, holdPolicy } from "./compact.ts";
import { adapterFor } from "./agent/index.ts";
import { captureNote } from "./capture.ts";
import { approvals, describeApprovals } from "./approvals.ts";
import { readRepoConfig } from "./config.ts";
import { git } from "./git.ts";
import { repoIdentity } from "./identity.ts";
import { labelsNote } from "./labels.ts";
import { launcherNote } from "./launcher.ts";
import { LthError } from "./output.ts";
import { configHome, repoConfigFile } from "./paths.ts";
import { sensitiveOf } from "./risk.ts";
import { runtimeNote } from "./runtime.ts";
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
  // Asked where there is no config, the hook would let everything through: that says nothing of the copy it runs.
  const guard = configured
    ? adapter.gitGuardStatus(cwd)
    : { ok: false, detail: "it holds only in a repo with a lathe config: set this one up with lth config set" };

  return [
    { name: "read hook", ...adapter.hookStatus(cwd) },
    { name: "git guard", ...guard },
  ];
}

/** What doctor tells without failing on it: whether a network sandbox contains the agent, the commit the hook runs, which lth is on PATH, how task sessions run, whether another harness's skills overlap lathe's, whether Playwright is here for screenshots, and the labels the tracker lacks. */
export function notes(cwd: string): Check[] {
  const sandbox = adapterFor().sandboxStatus(cwd);

  return [
    { name: "network sandbox", ok: sandbox.ok, detail: sandbox.detail },
    riskNote(cwd),
    runtimeNote(),
    launcherNote(),
    sessionNote(),
    { name: "session start", ...adapterFor().sessionStartStatus(cwd) },
    { name: "overlapping skills", ...adapterFor().overlapStatus() },
    compactionNote(cwd),
    captureNote(),
    labelsNote(() => trackerFor(cwd)),
  ];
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
    if (e instanceof LthError)
      return [repo, { name: "repo config", ok: false, detail: `${e.message}: ${e.hint}` }, ...hookChecks(cwd, false)];

    throw e;
  }

  if (!existsSync(file))
    return [
      repo,
      { name: "repo config", ok: false, detail: "no config for this repo yet" },
      approvalsCheck(cwd),
      ...hookChecks(cwd, false),
    ];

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
