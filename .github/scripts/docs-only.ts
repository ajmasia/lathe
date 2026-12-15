/**
 * Exits 0 when every changed file read from stdin (one per line, as `git diff --name-only` gives
 * them) is documentation, else 1; an empty list is not proof and exits 1. Runs before `npm ci`.
 */
import { readFileSync } from "node:fs";
import { isDoc } from "../../src/docs.ts";

const files = readFileSync(0, "utf8")
  .split("\n")
  .filter((f) => f !== "");

process.exit(files.length > 0 && files.every(isDoc) ? 0 : 1);
