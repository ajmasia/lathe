// This repo's changelog (ADR 0022): each change writes its entry as `changes/<issue>.md`, and a release gathers them
// into CHANGELOG.md. It is lathe's own convention, not one lth puts on the repos it works on (ADR 0002).
//
//   npm run changelog -- <version>          gather the fragments under <version> and remove them
//   npm run release-notes -- <version>      print <version>'s section, without its heading, for its GitHub Release
//   node scripts/changelog.ts check <branch> fail when CHANGELOG.md is in the files on stdin, off a release branch,
//                                            or when stdin lists none

import { existsSync, readdirSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export type Fragment = { issue: number; section: string; entries: string };

/** The sections a fragment may name, in the order a version lists them (Keep a Changelog). */
export const sections = ["Added", "Changed", "Removed", "Fixed", "Security"];

const order = ["Added", "Changed", "Deprecated", "Removed", "Fixed", "Security"];

/**
 * A fragment's file: its name is its issue, its first line its section, the rest its entries. A later line that is only
 * a section's name starts the next section (#301), so one change may add one thing and fix another.
 */
export function parseFragment(name: string, text: string): Fragment[] {
  const where = `changes/${name}`;
  const issue = /^(\d+)\.md$/.exec(name)?.[1];

  if (!issue) throw new Error(`${where}: a fragment is named by its issue, <issue>.md`);

  const [first = "", ...rest] = text.split(/\r?\n/);
  const parts: { section: string; lines: string[] }[] = [{ section: first.trim(), lines: [] }];

  if (!sections.includes(parts[0]!.section)) throw new Error(`${where}: its first line is its section, one of ${sections.join(", ")}`);

  for (const line of rest) {
    // A section starts only on a line of its exact name, unindented: an indented one continues an entry.
    const name = line.trimEnd();

    if (sections.includes(name)) parts.push({ section: name, lines: [] });
    else if (/^\S/.test(line) && sections.some((s) => s.toLowerCase() === line.trim().toLowerCase()))
      throw new Error(
        `${where}: ${line.trim()} is not a section; write it as ${sections.find((s) => s.toLowerCase() === line.trim().toLowerCase())}`,
      );
    else parts.at(-1)!.lines.push(line);
  }

  const seen = new Set<string>();

  return parts.map(({ section, lines }) => {
    const entries = lines.join("\n").trim();

    if (seen.has(section)) throw new Error(`${where}: it names ${section} twice; put its entries under one`);

    seen.add(section);

    if (!entries) throw new Error(`${where}: it has no entry after its section ${section}`);

    if (/^#/m.test(entries)) throw new Error(`${where}: its entries hold no heading; a section is a line of its name alone`);

    return { issue: Number(issue), section, entries };
  });
}

/** CHANGELOG.md with Unreleased's entries and the fragments' under `version`, and Unreleased left empty. */
export function gather(changelog: string, fragments: Fragment[], version: string, date: string): string {
  if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version)) throw new Error(`${version}: a version is SemVer, such as 0.1.0`);

  if (changelog.includes(`## [${version}]`)) throw new Error(`${version} is already in CHANGELOG.md`);

  const start = changelog.indexOf("## [Unreleased]\n");

  if (start < 0) throw new Error("CHANGELOG.md has no ## [Unreleased] section");

  const bodyStart = start + "## [Unreleased]\n".length;
  const next = changelog.slice(bodyStart).search(/^## /m);
  const end = next < 0 ? changelog.length : bodyStart + next;
  const [loose = "", ...blocks] = changelog.slice(bodyStart, end).split(/^### /m);
  const held = new Map<string, string[]>();

  if (loose.trim()) throw new Error("CHANGELOG.md's Unreleased holds text outside a ### section: move it into one");

  for (const block of blocks) {
    const [heading = "", ...lines] = block.split("\n");
    const text = lines.join("\n").trim();

    if (text) held.set(heading.trim(), [...(held.get(heading.trim()) ?? []), text]);
  }

  for (const fragment of [...fragments].sort((a, b) => a.issue - b.issue))
    held.set(fragment.section, [...(held.get(fragment.section) ?? []), fragment.entries]);

  const names = [...order.filter((s) => held.has(s)), ...[...held.keys()].filter((s) => !order.includes(s))];
  const body = names.map((s) => `### ${s}\n\n${held.get(s)!.join("\n")}\n`).join("\n");
  const tail = changelog.slice(end);

  return `${changelog.slice(0, bodyStart)}\n## [${version}] - ${date}\n\n${body}${tail ? `\n${tail}` : ""}`;
}

/** Gathers `root`'s fragments into its CHANGELOG.md under `version` and removes them; on any refusal, changes nothing. */
export function release(root: string, version: string, date: string): { ok: boolean; message: string } {
  const folder = join(root, "changes");
  const names = existsSync(folder) ? readdirSync(folder).sort() : [];

  if (names.length === 0) return { ok: false, message: "no fragments in changes/: nothing to release, CHANGELOG.md is unchanged" };

  try {
    const fragments = names.flatMap((name) => parseFragment(name, readFileSync(join(folder, name), "utf8")));
    const file = join(root, "CHANGELOG.md");

    writeFileSync(file, gather(readFileSync(file, "utf8"), fragments, version, date));
  } catch (error) {
    return { ok: false, message: `${(error as Error).message}; nothing changed` };
  }

  for (const name of names) unlinkSync(join(folder, name));

  rmdirSync(folder);

  return { ok: true, message: `${version}: ${names.length} fragments gathered into CHANGELOG.md` };
}

/** The section of `version` in `changelog`, without its heading: the notes of its GitHub Release. */
export function releaseNotes(changelog: string, version: string): string {
  const [, ...blocks] = changelog.split(/^## /m);
  const block = version === "Unreleased" ? undefined : blocks.find((text) => text.startsWith(`[${version}]`));

  if (block === undefined) throw new Error(`${version} is not in CHANGELOG.md`);

  return block.split("\n").slice(1).join("\n").trim();
}

/** Whether a pull request from `branch` may change the files `listed`, one per line: only a release changes CHANGELOG.md. */
export function checkChanges(branch: string, listed: string): { ok: boolean; message: string } {
  const files = listed.split("\n").filter(Boolean);

  if (files.length === 0) return { ok: false, message: "no changed files listed: the check cannot tell" };

  if (branch.startsWith("release/") || !files.includes("CHANGELOG.md")) return { ok: true, message: "" };

  return { ok: false, message: "CHANGELOG.md changes only in a release/* branch: write the entry as changes/<issue>.md (ADR 0022)" };
}

function main(args: string[]): number {
  const [command, value, ...extra] = args;

  if (command === "check" && value && extra.length === 0) {
    const result = checkChanges(value, readFileSync(0, "utf8"));

    if (!result.ok) console.error(result.message);

    return result.ok ? 0 : 1;
  }

  if (command === "notes" && value && extra.length === 0) {
    try {
      console.log(releaseNotes(readFileSync("CHANGELOG.md", "utf8"), value));

      return 0;
    } catch (error) {
      console.error((error as Error).message);

      return 1;
    }
  }

  if (command && !value && command !== "check" && command !== "notes") {
    const result = release(process.cwd(), command, new Date().toISOString().slice(0, 10));

    (result.ok ? console.log : console.error)(result.message);

    return result.ok ? 0 : 1;
  }

  console.error(
    "usage: npm run changelog -- <version> | npm run release-notes -- <version> | node scripts/changelog.ts check <branch> < files",
  );

  return 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
