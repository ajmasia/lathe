/**
 * Exits 0 when every changed file read from stdin (one per line, as `git diff --name-only` gives
 * them) is documentation, else 1; an empty list is not proof and exits 1. Runs before `npm ci`.
 *
 * Documentation is lathe's tier 0 rule, less the Markdown this repo treats as code: the skills and the
 * agent's instructions, which lathe installs and the suite reads.
 */
import { readFileSync } from "node:fs";
import { isDoc } from "../../src/docs.ts";

const code = (file: string) => file.startsWith("skills/") || file === "AGENTS.md" || file === "CLAUDE.md";

const files = readFileSync(0, "utf8")
  .split("\n")
  .filter((f) => f !== "");

process.exit(files.length > 0 && files.every((f) => isDoc(f) && !code(f)) ? 0 : 1);
