/**
 * The Claude Code adapter's skills (ADR 0009): lathe's skills installed as `lth-<name>` in the user's skills folder,
 * each recorded by its hash so uninstall removes only the copies the user did not change.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { stateHome } from "../paths.ts";

const skillsSource = join(import.meta.dirname, "..", "..", "skills");

/** lathe's skills, by folder name in the source: each installs as `lth-<name>` in the user's skills folder. */
function ourSkills(): { name: string; text: string }[] {
  return readdirSync(skillsSource, { withFileTypes: true })
    .filter((e) => e.isDirectory() && existsSync(join(skillsSource, e.name, "SKILL.md")))
    .map((e) => ({ name: `lth-${e.name}`, text: readFileSync(join(skillsSource, e.name, "SKILL.md"), "utf8") }));
}

const skillFile = (configDir: string, name: string) => join(configDir, "skills", name, "SKILL.md");

const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

/**
 * What lathe installed, by the skill file's full path (one agent config folder or several): the hash
 * of the text it wrote, so an older copy of its own is told from the user's edit.
 */
const installedMark = () => join(stateHome(), "lth", "claude-installed-skills.json");

function installed(): Record<string, string> {
  try {
    const value: unknown = JSON.parse(readFileSync(installedMark(), "utf8"));

    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, string>) : {};
  } catch {
    return {};
  }
}

function setInstalled(record: Record<string, string>): void {
  if (Object.keys(record).length === 0) return rmSync(installedMark(), { force: true });

  mkdirSync(dirname(installedMark()), { recursive: true, mode: 0o700 });
  writeFileSync(installedMark(), JSON.stringify(record, null, 2) + "\n", { mode: 0o600 });
}

/** Whether the copy on disk is one lathe wrote (as recorded, or this lathe's own text), not one the user changed. */
function oursOnDisk(file: string, record: Record<string, string>, current?: string): boolean {
  const text = readFileSync(file, "utf8");

  return (record[file] !== undefined && sha(text) === record[file]) || text === current;
}

/** Whether a recorded skill file is in this agent config folder's skills. */
const isHere = (configDir: string, file: string) => file.startsWith(join(configDir, "skills") + "/");

/** Removes a skill's SKILL.md, and its folder only when nothing else is left in it. */
function removeSkill(file: string): void {
  rmSync(file, { force: true });

  if (readdirSync(dirname(file)).length === 0) rmSync(dirname(file), { recursive: true, force: true });
}

/**
 * Writes each skill whose copy differs. A copy the user changed is backed up before it is replaced,
 * and a skill of an earlier lathe that is no longer shipped is removed when it is still lathe's own.
 */
export function installSkills(
  configDir: string,
  backup: (text: string, name: string) => string,
): { files: string[]; backups: string[]; changed: boolean } {
  const record = installed();
  const next: Record<string, string> = Object.fromEntries(Object.entries(record).filter(([file]) => !isHere(configDir, file)));
  const backups: string[] = [];
  let changed = false;

  const files = ourSkills().map(({ name, text }) => {
    const file = skillFile(configDir, name);

    next[file] = sha(text);

    if (existsSync(file) && readFileSync(file, "utf8") === text) return file;

    if (existsSync(file) && !oursOnDisk(file, record)) backups.push(backup(readFileSync(file, "utf8"), `skill-${name}.md`));

    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
    changed = true;

    return file;
  });

  for (const file of Object.keys(record).filter((f) => isHere(configDir, f))) {
    if (next[file] || !existsSync(file) || !oursOnDisk(file, record)) continue;

    removeSkill(file);
    changed = true;
  }

  setInstalled(next);

  return { files, backups, changed };
}

/**
 * Removes lathe's skills from this agent config folder: those it recorded, and any copy of this
 * lathe's own text should the record be lost. A copy the user changed, and any file the user added,
 * is left where it is.
 */
export function uninstallSkills(configDir: string): { files: string[]; changed: boolean } {
  const record = installed();
  const shipped = new Map(ourSkills().map(({ name, text }) => [skillFile(configDir, name), text]));
  const kept: string[] = [];
  let changed = false;

  for (const file of new Set([...Object.keys(record).filter((f) => isHere(configDir, f)), ...shipped.keys()])) {
    if (!existsSync(file)) continue;

    if (!oursOnDisk(file, record, shipped.get(file))) {
      if (record[file] !== undefined) kept.push(file);

      continue;
    }

    removeSkill(file);
    changed = true;
  }

  setInstalled(Object.fromEntries(Object.entries(record).filter(([file]) => !isHere(configDir, file))));

  return { files: kept, changed };
}
