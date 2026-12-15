import { matchesGlob } from "node:path";
import { getValue, readRepoConfig } from "./config.ts";
import { git } from "./git.ts";
import { repoIdentity } from "./identity.ts";
import { LthError } from "./output.ts";

/** A change's risk, from its files alone: the tier, why, and the files grouped by area. */
export interface Risk {
  tier: 0 | 1 | 2;
  why: string;
  areas: { area: string; files: string[] }[];
}

/** Documentation: Markdown and reStructuredText files, and anything under docs/. */
const isDoc = (file: string) => /\.(md|mdx|rst)$/i.test(file) || file.startsWith("docs/");

/** A file's area: the first two levels of its path (src/agent), or the file itself at the top. */
const areaOf = (file: string) => file.split("/").slice(0, 2).join("/");

/** The repo's sensitive paths, `risk.tier2`: a list of globs, or one glob per line or comma. */
export function sensitiveOf(cwd: string): string[] {
  const raw = getValue(readRepoConfig(repoIdentity(cwd).id), "risk.tier2");
  const list = Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(/[\n,]/) : [];

  return list.map((g) => String(g).trim()).filter(Boolean);
}

/**
 * The files the branch changes against the pull request's base (where it left it), as the pull request
 * will show them. A base not fetched here (one the forge named) falls back to the next one given: the
 * branch the task started from.
 */
export function changedFiles(cwd: string, ...bases: string[]): string[] {
  const from = bases.flatMap((b) => [`origin/${b}`, b]).find((b) => git(cwd, "rev-parse", "--verify", "--quiet", b).ok);

  if (!from) throw new LthError(`the base ${bases[0]} is not here`, "fetch it, then preview again");

  const point = git(cwd, "merge-base", "HEAD", from).out;

  return git(cwd, "-c", "core.quotePath=false", "diff", "--name-only", `${point}..HEAD`).out.split("\n").filter(Boolean);
}

/** Tier 0 when only documentation changes, 2 when a file matches the repo's `risk.tier2`, else 1. */
export function riskOf(files: string[], sensitive: string[]): Risk {
  const hits = files.filter((f) => sensitive.some((g) => matchesGlob(f, g)));
  const areas = new Map<string, string[]>();

  for (const f of files) areas.set(areaOf(f), [...(areas.get(areaOf(f)) ?? []), f]);

  const grouped = [...areas].map(([area, list]) => ({ area, files: list }));

  if (hits.length > 0) return { tier: 2, why: `sensitive paths (risk.tier2): ${hits.join(", ")}`, areas: grouped };

  if (files.length > 0 && files.every(isDoc)) return { tier: 0, why: "documentation only", areas: grouped };

  return { tier: 1, why: "code changes", areas: grouped };
}

/** lth's part of the Risk section. */
export function riskText(risk: Risk): string {
  const lines = risk.areas.map(({ area, files }) => `- \`${area}\`: ${files.map((f) => `\`${f}\``).join(", ")}`);

  return [`**Tier ${risk.tier}**: ${risk.why}.`, "", ...lines].join("\n");
}

/** The body with lth's Risk part: under the author's own Risk section when there is one, else as a new section at the end. */
export function withRisk(body: string, text: string): string {
  const lines = body.replace(/\s+$/, "").split("\n");
  const at = lines.findIndex((l) => /^##\s+risk\s*$/i.test(l.trim()));

  if (at < 0) return `${lines.join("\n")}\n\n## Risk\n\n${text}\n`;

  // The author's section runs to the next heading of the same level or above.
  let end = lines.findIndex((l, i) => i > at && /^#{1,2}\s/.test(l));

  if (end < 0) end = lines.length;

  const mine = lines
    .slice(at + 1, end)
    .join("\n")
    .replace(/\s+$/, "");

  return (
    [
      ...lines.slice(0, at + 1),
      mine.replace(/^\n+/, "") ? `${mine}\n\n${text}` : `\n${text}`,
      ...(end < lines.length ? ["", ...lines.slice(end)] : []),
    ].join("\n") + "\n"
  );
}
