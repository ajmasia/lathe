/**
 * What a push would publish of a wiki kept in its repo (#341, ADR 0046): in a repo others may read, each of its texts is
 * shown to the user, with the second review, before it leaves this machine. Every unpushed commit counts, not only the
 * last text: one that was committed and taken out is still in the history a push carries.
 */
import { getValue, readRepoConfig } from "./config.ts";
import type { Forge } from "./contract.ts";
import { gitRaw } from "./git.ts";
import { repoIdentity } from "./identity.ts";
import { act, type Result } from "./output.ts";
import { hashOf, quoted, secondReview } from "./publish.ts";
import { impliedInRepo, SHARED_FILE } from "./shared.ts";
import type { Ask } from "./subagent.ts";
import type { TaskState } from "./task.ts";
import { REPO_WIKI } from "./vault.ts";

/** What a push needs to show the wiki before it leaves; what is missing is taken as the strictest. */
export interface PushGate {
  forge?: Pick<Forge, "name" | "visibility">;
  ask?: Ask;
  approve?: string;
}

/** One text of a wiki file some unpushed commit holds. */
interface Version {
  file: string;
  change: "new" | "changed" | "removed";
  /** Its content's id, empty for a removal. */
  blob: string;
  /** Not the branch's last text: only the history carries it. */
  superseded?: true;
}

const idOf = (v: Version) => `${v.file}@${v.blob}`;

const ofWiki = (path: string) => path === REPO_WIKI || path.startsWith(`${REPO_WIKI}/`);

/**
 * Every text of the wiki the commits origin does not have hold, oldest first, each once; undefined when git cannot say.
 * A merge counts for what it holds that none of its parents did.
 */
function unpushed(cwd: string, tip: string): Version[] | undefined {
  // What the user's git config could change of the output is given here.
  const plain = ["--no-show-signature", "--no-relative", "--no-renames", "--no-abbrev", "--ignore-submodules=none"];
  const log = gitRaw(
    cwd,
    ...["-c", "log.showRoot=true", "log", "--reverse", "--topo-order", "--format=", "--raw", "-c", "-z", ...plain],
    ...[tip, "--not", "--remotes=origin", "--"],
  );

  if (!log.ok) return undefined;

  const found = new Map<string, Version>();
  const words = log.out.split("\0");

  for (let i = 0; i < words.length; i++) {
    // `:<modes> <ids> <status>`, with a colon, a mode and an id per parent, then the path as the next word.
    const entry = /^\n*(:+)([0-7]{6} )+((?:[0-9a-f]{40,64} )+)([A-Z]+)\d*$/.exec(words[i]!);

    if (!entry) continue;

    const file = words[++i]!;

    if (!ofWiki(file)) continue;

    const ids = entry[3]!.trim().split(" ");
    const none = (id: string) => /^0+$/.test(id);
    const last = ids.at(-1)!;
    const version: Version = {
      file,
      change: none(last) ? "removed" : ids.slice(0, -1).every(none) ? "new" : "changed",
      blob: none(last) ? "" : last,
    };

    found.set(idOf(version), found.get(idOf(version)) ?? version);
  }

  return [...found.values()].map((v) => {
    const now = gitRaw(cwd, "rev-parse", "--verify", "--quiet", `${tip}:${v.file}`).out.trim();

    return now === v.blob ? v : { ...v, superseded: true as const };
  });
}

/** Whether the repo keeps its wiki in itself, as its config or the branch says: a setting changed since hides nothing. */
function keepsWiki(cwd: string, tip: string, versions: Version[]): boolean {
  const schema = `${REPO_WIKI}/AGENTS.md`;
  const settings = `${REPO_WIKI}/${SHARED_FILE}`;

  return (
    getValue(readRepoConfig(repoIdentity(cwd).id), "vault.place") === "repo" ||
    impliedInRepo(cwd) ||
    versions.some((v) => v.file === schema || v.file === settings) ||
    gitRaw(cwd, "cat-file", "-e", `${tip}:${schema}`).ok
  );
}

/** A version with its exact text; what is not text is named so, with the command that gives its bytes. */
function shown(cwd: string, v: Version): Omit<Version, "blob"> & { text?: string; notText?: string } {
  const { blob, ...rest } = v;

  if (blob === "") return rest;

  const { ok, out } = gitRaw(cwd, "cat-file", "blob", blob);

  return ok && !/[\0\uFFFD]/.test(out) ? { ...rest, text: out } : { ...rest, notText: `look at it with git cat-file -p ${blob}` };
}

/** Who reads the repo, as the forge says; a forge that is missing or fails says nothing, which counts as public. */
function audience(forge: PushGate["forge"]): "public" | "private" | "unknown" {
  try {
    return forge?.visibility() ?? "unknown";
  } catch {
    return "unknown";
  }
}

/**
 * The push's stop for the wiki's texts the user has not approved, as its preview, or the ids of those it carries with the
 * hash they approved. Nothing to show with no change in the wiki or in a private repo. No approval policy skips it.
 */
export function wikiGate(
  cwd: string,
  task: TaskState,
  tip: string,
  approved: Set<string>,
  force: boolean,
  gate: PushGate,
  scanner: { warning?: string; unscanned?: string } = {},
): { stop: Result } | { stop?: undefined; ids: string[] } {
  const all = unpushed(cwd, tip);
  const again = `lth work push ${quoted(task.issue)}${force ? " --force" : ""}`;

  if (all === undefined)
    return {
      stop: act(`git cannot say what ${task.branch} would publish of the wiki, so nothing was pushed`, `see git log, then ${again}`),
    };

  const versions = all.filter((v) => !approved.has(idOf(v)));

  if (versions.length === 0 || !keepsWiki(cwd, tip, all)) return { ids: [] };

  const readers = audience(gate.forge);

  if (readers === "private") return { ids: [] };

  const ids = versions.map(idOf);
  const name = gate.forge?.name ?? "the forge";
  const hash = hashOf(
    name,
    repoIdentity(cwd).id,
    `push ${task.branch}`,
    JSON.stringify(versions.map((v) => [idOf(v), v.superseded === true])),
  );

  if (gate.approve === hash) return { ids };

  const wiki = versions.map((v) => shown(cwd, v));
  const texts = wiki.map((v) => `${v.file}\n\n${v.text ?? v.notText ?? "(removed)"}`).join("\n\n");
  const review = gate.ask
    ? secondReview({ name, visibility: () => readers }, texts, cwd, gate.ask)
    : { ran: false as const, reason: "no agent to ask" };
  const past = versions.filter((v) => v.superseded).length;
  const warnings = [
    // Nothing was pushed: the push's own words for a scanner that failed do not hold here.
    ...(scanner.unscanned ? [`${scanner.unscanned} it did not check these texts.`] : scanner.warning ? [scanner.warning] : []),
    ...(review && !review.ran
      ? [
          `WARNING: the second review did not run (${review.reason}); ${scanner.unscanned ? "nobody" : "nobody but the scanner"} checked these texts.`,
        ]
      : []),
  ];

  return {
    stop: act(
      (gate.approve === undefined ? "" : "the approved hash is not this preview's, so nothing was pushed; ") +
        `preview: ${readers === "public" ? "this repo is public" : "lathe cannot tell who reads this repo"}, and this push would publish these texts of its wiki: show the user each one (wiki) and the second review, and push only after their OK` +
        (past > 0
          ? `; ${past} of them ${past === 1 ? "is" : "are"} no longer in the branch's last commit (superseded) but would be published in its history: to keep one out, rewrite the commits that hold it`
          : ""),
      `after the user's OK: ${again} --approve ${hash}`,
      {
        branch: task.branch,
        visibility: readers,
        wiki,
        ...(review ? { review } : {}),
        hash,
        ...(warnings.length > 0 ? { warning: warnings.join(" ") } : {}),
      },
    ),
  };
}

/** The wiki's texts earlier pushes of the task carried with the user's OK: a rebase of the same text asks nothing again. */
export const approvedWiki = (events: Record<string, unknown>[]): Set<string> =>
  new Set(events.flatMap((e) => (e.event === "pushed" && Array.isArray(e.wiki) ? (e.wiki as string[]) : [])));
