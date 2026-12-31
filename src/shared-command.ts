/** What the user does with the settings a team shares (ADR 0049): write one, accept its commands, and what doctor says of them. */
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { getValue, readRepoConfig, recordEvent, setValue, updateConfigFile } from "./config.ts";
import type { Check } from "./doctor.ts";
import { shownValue } from "./env-local.ts";
import { repoIdentity } from "./identity.ts";
import { act, done, fail, LthError, type Result } from "./output.ts";
import { hashOf } from "./publish.ts";
import { acceptCommands, isShared, isUnsafe, SHARED_FILE, sharedReport, unreachable } from "./shared.ts";
import { vault } from "./vault.ts";
import { linkAmong } from "./vault-index.ts";
import { linked, offBranch } from "./vault-repo.ts";

/** Why a key or its value is not one a team shares, or undefined for one it does. */
export function sharedSetProblem(cwd: string, key: string, value: string): string | undefined {
  if (!isShared(key)) return `${key} is not a setting a team shares: it is the user's own, or this machine's`;

  return isUnsafe(cwd, key, value) ? `${key} ${JSON.stringify(value)} is one lathe would refuse from the shared settings` : undefined;
}

/**
 * `lth config set --shared <key> <value>`: writes it in `lathe.yaml` beside the wiki. In the repo, on the branch checked out,
 * never on the base: it has effect once it is merged.
 */
export function setShared(cwd: string, key: string, value: string): Result {
  const place = vault(cwd);

  if ("problem" in place) return fail(place.problem, "fix the setting with lth config set");

  if (!("project" in place))
    return act(
      "the shared settings live beside the project's wiki, and this repo has none",
      "choose its place: lth config set vault.place",
    );

  const refused = offBranch(cwd, place);

  // Not a task's to write, as a page of the wiki is: it takes a branch of its own.
  if (refused)
    return { ...refused, hint: "from the main checkout, on a branch for it: git switch -c chore/shared-settings, then run it again" };

  const { project, root } = place;
  const file = join(project, SHARED_FILE);
  const link = linkAmong(root === undefined ? [file] : [dirname(project), project, file]);

  if (link) return linked(link);

  if (root === undefined && !existsSync(dirname(project)))
    return fail(`the folder of ${project} does not exist`, "create it, or mount its disk, then run lth again");

  const { id } = repoIdentity(cwd);

  mkdirSync(project, { recursive: true });

  try {
    updateConfigFile(
      file,
      (doc) => {
        const repo = getValue(doc, "repo");

        // Outside the repo the folder may be another project's: its settings are never mixed with this one's.
        if (repo !== undefined && repo !== id && root === undefined)
          throw new LthError(
            `${file} holds the settings of ${JSON.stringify(repo)}, not of ${id}`,
            "give this repo a folder of its own",
            3,
          );

        if (repo === undefined) setValue(doc, "repo", id);

        setValue(doc, key, value);
      },
      0o644,
    );
  } catch (e) {
    if (e instanceof LthError && e.code === 3) return act(e.message, e.hint);

    throw e;
  }

  recordEvent(id, { command: "config set --shared", key });

  const own = getValue(readRepoConfig(id), key);

  return done({
    key,
    value: shownValue(key, value),
    file,
    ...(root === undefined ? {} : { next: "commit it on this branch: it has effect once its pull request is merged" }),
    ...(own === undefined || own === null || key === "risk.tier2" ? {} : { yours: shownValue(key, own) }),
  });
}

/**
 * `lth config accept [--approve <hash>]`: the shared commands that wait for the user, each as it would run, then their yes to
 * exactly those, on this machine.
 */
export function acceptShared(cwd: string, approve?: string): Result {
  const report = sharedReport(cwd);

  if (report === undefined) return done({ skipped: "this repo has no shared settings" });

  const { file, foreign, pending, refused } = report;
  const bad = refused.length > 0 ? { refused } : {};

  if (foreign !== undefined)
    return act(`${file} names ${foreign}, not this repo: none of it is used`, "point vault.place at this repo's wiki");

  if (pending.length === 0)
    return refused.length > 0
      ? act(`lathe refuses these values in ${file}, and nothing else waits: ${refused.join(", ")}`, "fix them there, or set your own", bad)
      : done({ file, pending });

  const { id } = repoIdentity(cwd);
  const hash = hashOf("lathe", id, "shared commands", JSON.stringify(pending.map(({ key, value }) => [key, value])));

  if (approve === hash) {
    acceptCommands(cwd, pending);
    recordEvent(id, { command: "config accept", keys: pending.map(({ key }) => key) });

    return done({ file, accepted: pending.map(({ key, value }) => ({ key, value })) });
  }

  return act(
    (approve === undefined ? "" : "the approved hash is not this preview's, so nothing was accepted; ") +
      "preview: these commands come from the team's shared settings and lathe would run them on this machine: show the user each one (pending), and what it was before when it changed",
    `after the user's OK: lth config accept --approve ${hash}`,
    { file, pending, ...bad, hash },
  );
}

const NAME = "shared settings";

/** A repo with no config of the user's is ready with its team's. */
export function sharedReady(cwd: string): Check | undefined {
  try {
    const report = sharedReport(cwd);

    return report === undefined || report.foreign !== undefined
      ? undefined
      : { name: "repo config", ok: true, detail: `the team's shared settings, ${report.file}` };
  } catch (e) {
    if (e instanceof LthError) return { name: "repo config", ok: false, detail: `${e.message}: ${e.hint}` };

    throw e;
  }
}

/** What doctor says of the shared settings: none where the repo has none, nor a file on its way. */
export function sharedNote(cwd: string): Check[] {
  try {
    repoIdentity(cwd);
  } catch {
    return [];
  }

  try {
    const report = sharedReport(cwd);
    const away = unreachable(cwd);

    if (report === undefined) return away === undefined ? [] : [{ name: NAME, ok: false, detail: away }];

    if (report.foreign !== undefined)
      return [{ name: NAME, ok: false, detail: `${report.file} names ${report.foreign}, not this repo: none of it is used` }];

    const wrong = [
      report.ignored.length > 0
        ? `no effect there, as each is the user's own, this machine's or not a setting: ${report.ignored.join(", ")}`
        : undefined,
      report.refused.length > 0 ? `lathe refuses these values, and what reads them stops: ${report.refused.join(", ")}` : undefined,
      report.pending.length > 0
        ? `not run until the user accepts them (lth config accept): ${report.pending.map(({ key }) => key).join(", ")}`
        : undefined,
      away,
    ].filter(Boolean);

    return [{ name: NAME, ok: wrong.length === 0, detail: [report.file, ...wrong].join("; ") }];
  } catch (e) {
    if (e instanceof LthError) return [{ name: NAME, ok: false, detail: `${e.message}: ${e.hint}` }];

    throw e;
  }
}
