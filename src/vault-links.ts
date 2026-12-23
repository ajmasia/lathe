/**
 * What a `[[link]]` in the project wiki leads to (#153): the one rule for what `lth vault lint` reports as broken and
 * for the earlier sources `lth vault wiki` keeps on a page.
 */
import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { basename, isAbsolute, join, relative, sep } from "node:path";

export interface Note {
  /** Its path inside `wiki/` or `raw/`, without `.md`. */
  name: string;
  file: string;
}

/** What Obsidian compares a link by: any case, in NFC. */
const key = (name: string) => name.normalize("NFC").toLowerCase();

/** The notes under a folder, by name; none in a hidden folder (`.trash`), and none that a link takes outside it. */
export function notesIn(folder: string): Note[] {
  if (!existsSync(folder)) return [];

  const root = realpathSync(folder);

  return readdirSync(folder, { recursive: true, encoding: "utf8" })
    .filter((path) => path.endsWith(".md") && !path.split(sep).some((part) => part.startsWith(".")))
    .filter((path) => {
      // A link may lead nowhere: it is no note then.
      if (!existsSync(join(folder, path)) || !statSync(join(folder, path)).isFile()) return false;

      const rel = relative(root, realpathSync(join(folder, path)));

      return !rel.startsWith("..") && !isAbsolute(rel);
    })
    .map((path) => ({ name: path.split(sep).join("/").slice(0, -".md".length), file: join(folder, path) }))
    .sort((a, b) => (a.name < b.name ? -1 : 1));
}

/** The notes of a layer by every name a link may give them. */
export type Targets = Map<string, Note[]>;

/** The notes each link target leads to: a note's name, or its path from any folder up to the vault's. */
export function targets(project: string, layer: "wiki" | "raw", notes: Note[]): Targets {
  const byTarget = new Map<string, Note[]>();

  for (const note of notes) {
    const parts = [basename(project), layer, ...note.name.split("/")];

    for (let i = 0; i < parts.length; i++) {
      const target = key(parts.slice(i).join("/"));

      byTarget.set(target, [...(byTarget.get(target) ?? []), note]);
    }
  }

  return byTarget;
}

/** What a link's text names, without its alias or heading. */
export const linkTarget = (link: string) => link.split(/\\?\||#/)[0]!.trim();

/** The notes a target leads to: as written first, as a title may end in `.md` itself, then without its `.md`. */
export const notesOf = (to: Targets, target: string): Note[] => to.get(key(target)) ?? to.get(key(target.replace(/\.md$/i, ""))) ?? [];
