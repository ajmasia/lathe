/** Who reviews a pull request (#226): proposed with where each comes from, and asked for only through the approved `--reviewer`. */
import { existsSync, readFileSync } from "node:fs";
import { getValue, readRepoConfig } from "./config.ts";
import type { Forge } from "./contract.ts";
import { gitRaw } from "./git.ts";
import { repoIdentity } from "./identity.ts";
import { LthError } from "./output.ts";
import { quoted } from "./publish.ts";
import { taskFiles } from "./task.ts";

/** A login, or a team as `org/team`: what a forge takes as a reviewer, and nothing that could be read as anything else. */
const REVIEWER = /^[A-Za-z0-9][A-Za-z0-9_.-]*(?:\/[A-Za-z0-9][A-Za-z0-9_.-]*)?$/;

/** How many people the recent reviews propose, and how many files a source names. */
const RECENT = 3;
const NAMED = 3;

export interface Proposed {
  reviewer: string;
  /** Where the proposal comes from: CODEOWNERS, `pr.reviewers`, recent reviews. */
  from: string[];
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** A setting's value as a list: a list, or names split at commas and spaces, each with or without its `@`. */
const namesOf = (raw: unknown): string[] =>
  (Array.isArray(raw) ? raw.map(String) : typeof raw === "string" ? raw.split(/[\s,]+/) : [])
    .map((n) => n.trim().replace(/^@/, ""))
    .filter(Boolean);

/** Why `pr.*` cannot take a value, or undefined: checked when it is set, so a preview never meets it. */
export function prSetProblem(user: boolean, key: string, value: string): string | undefined {
  if (key === "pr" || /^pr\.(draft|reviewers)\./.test(key))
    return `${key} would break lathe's pr settings: set pr.draft or pr.reviewers itself`;

  if (key !== "pr.draft" && key !== "pr.reviewers") return undefined;

  if (user) return `${key} is a repo setting only: one on this machine would never be read`;

  if (key === "pr.draft") return ["true", "false"].includes(value) ? undefined : `pr.draft is true or false, not ${JSON.stringify(value)}`;

  const wrong = namesOf(value).find((n) => !REVIEWER.test(n));

  return wrong === undefined ? undefined : `pr.reviewers takes logins, or teams as org/team, not ${JSON.stringify(wrong)}`;
}

const setting = (cwd: string, name: string) => getValue(readRepoConfig(repoIdentity(cwd).id), name);

/** Whether the deliver skill proposes a draft (`pr.draft`): false when unset; the user's answer wins. */
export function draftSetting(cwd: string): boolean {
  const value = setting(cwd, "pr.draft");

  if (value === undefined || value === null || value === "false") return false;

  if (value === "true") return true;

  throw new LthError(`pr.draft is ${JSON.stringify(value)}, not true or false`, "lth config set pr.draft true, or false");
}

/** The reviewers asked for with `--reviewer`, each once; the user is refused, as no forge asks an author to review. */
export function askedReviewers(forge: Forge, given: string[] = []): string[] {
  const out: string[] = [];

  for (const raw of given) {
    const name = raw.trim().replace(/^@/, "");

    if (!REVIEWER.test(name)) throw new LthError(`${JSON.stringify(raw)} is not a reviewer`, "give a login, or a team as org/team", 3);

    if (same(name, forge.viewer()))
      throw new LthError(`${name} is the user, who opens the pull request`, "ask someone else to review it", 3);

    if (!out.some((o) => same(o, name))) out.push(name);
  }

  return out;
}

/**
 * Whether `items` match `pattern`, where a star item takes any run of them. Going back only to the last star keeps
 * it from taking longer than the two lengths multiplied, whatever pattern a repo holds.
 */
function wild<P, I>(pattern: P[], items: I[], star: (p: P) => boolean, one: (p: P, i: I) => boolean): boolean {
  let p = 0;
  let i = 0;
  let last = -1;
  let from = 0;

  while (i < items.length) {
    if (p < pattern.length && star(pattern[p]!)) {
      last = p++;
      from = i;
    } else if (p < pattern.length && one(pattern[p]!, items[i]!)) {
      p++;
      i++;
    } else if (last >= 0) {
      p = last + 1;
      i = ++from;
    } else return false;
  }

  while (p < pattern.length && star(pattern[p]!)) p++;

  return p === pattern.length;
}

const partMatch = (pattern: string, part: string) =>
  wild(
    [...pattern],
    [...part],
    (c) => c === "*",
    (c, x) => c === "?" || c === x,
  );

/** Whether a CODEOWNERS pattern covers a file: gitignore's rules, but a `*` at the end takes no folder's content. */
export function owns(pattern: string, file: string): boolean {
  const folder = pattern.endsWith("/");
  const parts = pattern.replace(/^\/|\/$/g, "").split("/");
  // A slash at the start or in the middle ties it to the top of the repo.
  const anchored = pattern.startsWith("/") || parts.length > 1;
  const last = parts.at(-1)!;
  const whole = [...(anchored ? [] : ["**"]), ...parts];

  const match = (want: string[]) => wild(want, file.split("/"), (p) => p === "**", partMatch);

  if (folder) return match([...whole, "*", "**"]);

  // A name with no wildcard may be a folder's: everything in it is covered.
  return match(whole) || (!/[*?]/.test(last) && match([...whole, "**"]));
}

/** Each rule of a CODEOWNERS file: its pattern and its owners, emails left out, as no forge asks one to review. */
export function ownerRules(text: string): { pattern: string; owners: string[] }[] {
  return text.split(/\r?\n/).flatMap((line) => {
    // A space or a # escaped with a backslash belongs to the pattern.
    const words = line.match(/(?:\\.|\S)+/g) ?? [];
    const comment = words.findIndex((w) => w.startsWith("#"));
    const [pattern, ...owners] = comment < 0 ? words : words.slice(0, comment);

    if (pattern === undefined) return [];

    return [
      {
        pattern: pattern.replace(/\\(.)/g, "$1"),
        owners: owners.flatMap((o) => (o.startsWith("@") && REVIEWER.test(o.slice(1)) ? [o.slice(1)] : [])),
      },
    ];
  });
}

/** The repo's CODEOWNERS at `commit`, in the first place a forge reads it from. */
function codeowners(cwd: string, commit: string): string | undefined {
  for (const path of [".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS"]) {
    const found = gitRaw(cwd, "cat-file", "blob", `${commit}:${path}`);

    if (found.ok) return found.out;
  }

  return undefined;
}

const some = (names: string[]) => names.slice(0, NAMED).join(", ") + (names.length > NAMED ? ` and ${names.length - NAMED} more` : "");

/**
 * Who could review a change to `files`, each with where they come from: CODEOWNERS as the base has it, the repo's
 * `pr.reviewers`, and who reviewed the recent merged pull requests that touched those files. Never the user. Only a
 * proposal: lathe asks nobody until the user approves a preview that names them.
 */
export function proposeReviewers(
  forge: Forge,
  cwd: string,
  commit: string,
  files: string[],
): { proposedReviewers: Proposed[]; reviewsNotRead?: string } {
  const found: Proposed[] = [];
  const viewer = forge.viewer();

  const add = (reviewer: string, from: string) => {
    if (same(reviewer, viewer)) return;

    const known = found.find((f) => same(f.reviewer, reviewer));

    if (known) known.from.push(from);
    else found.push({ reviewer, from: [from] });
  };

  const rules = ownerRules(codeowners(cwd, commit) ?? "");
  const owned = new Map<string, string[]>();

  for (const file of files) {
    // The last rule that covers a file decides; one with no owners leaves it with none.
    for (const owner of rules.findLast((r) => owns(r.pattern, file))?.owners ?? []) owned.set(owner, [...(owned.get(owner) ?? []), file]);
  }

  for (const [owner, theirs] of owned) add(owner, `CODEOWNERS: ${some(theirs)}`);

  for (const name of namesOf(setting(cwd, "pr.reviewers"))) {
    if (!REVIEWER.test(name))
      throw new LthError(
        `pr.reviewers holds ${JSON.stringify(name)}`,
        "set logins, or teams as org/team, with lth config set pr.reviewers",
      );

    add(name, "pr.reviewers");
  }

  const recent = forge.recentReviews();

  if (!recent) return { proposedReviewers: found, reviewsNotRead: `${forge.name} did not say who reviewed the recent pull requests` };

  const reviewed = new Map<string, string[]>();

  for (const pr of recent) {
    if (!pr.files.some((f) => files.includes(f))) continue;

    for (const who of new Set(pr.reviewers))
      if (REVIEWER.test(who) && !same(who, viewer)) reviewed.set(who, [...(reviewed.get(who) ?? []), `#${pr.number}`]);
  }

  const most = [...reviewed].sort((a, b) => b[1].length - a[1].length).slice(0, RECENT);

  for (const [who, numbers] of most) add(who, `reviewed ${some(numbers)}`);

  return { proposedReviewers: found };
}

/**
 * What a preview says of the reviewers lathe does not ask: a forge asks the code owners by itself when a pull request
 * opens ready, or a draft turns ready, and the user's OK must not rest on nobody being asked.
 */
export const ownersAsked = (forge: Forge) =>
  `lathe asks only those given with --reviewer, but ${forge.name === "github" ? "GitHub itself asks" : `${forge.name} itself may ask`} the CODEOWNERS of the changed files as soon as it is ready for review, whatever --reviewer names: say so`;

/** The `--reviewer` flags as typed again in a command. */
export const reviewerFlags = (reviewers: string[]) => reviewers.map((r) => ` --reviewer ${quoted(r)}`).join("");

/**
 * Asks the approved reviewers one by one, so one the forge refuses stops no other (#248). Those refused are a warning
 * with each one's reason and the way to ask again, never tried again here, as the pull request stands already.
 */
export function requestApproved(
  forge: Forge,
  number: string,
  reviewers: string[],
  issue: string,
): { reviewers?: string[]; warning?: string } {
  if (reviewers.length === 0) return {};

  const refused: { who: string; why: string }[] = [];

  for (const who of reviewers) {
    try {
      if (!forge.requestReviewers(number, [who]).some((g) => same(g, who))) refused.push({ who, why: `${forge.name} gave no reason` });
    } catch (e) {
      if (!(e instanceof LthError)) throw e;

      refused.push({ who, why: e.message });
    }
  }

  if (refused.length === 0) return { reviewers };

  const names = refused.map((r) => r.who);

  return {
    reviewers: reviewers.filter((r) => !names.includes(r)),
    warning: `could not be asked to review it: ${refused.map((r) => `${r.who} (${r.why})`).join(", ")}; once the reason is fixed, to ask again: lth pr ready ${quoted(issue)}${reviewerFlags(names)}`,
  };
}

/** The reviewers given for a pull request already open that lathe never asked: `lth pr create` asks nobody then. */
export function reviewersLeft(
  dir: string,
  number: string,
  given: string[],
  issue: string,
): { reviewersNotAsked?: { names: string[]; ask: string } } {
  const file = taskFiles(dir).events;
  const asked = !existsSync(file)
    ? []
    : readFileSync(file, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l) as { event: string; number?: string; reviewers?: string[] })
        .flatMap((e) => (["pr-opened", "pr-ready"].includes(e.event) && e.number === number ? (e.reviewers ?? []) : []));
  const names = given.filter((g) => !asked.some((a) => same(a, g)));

  return names.length === 0 ? {} : { reviewersNotAsked: { names, ask: `lth pr ready ${quoted(issue)}${reviewerFlags(names)}` } };
}
