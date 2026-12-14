#!/usr/bin/env node

// The entry point: checks Node before loading lathe's TypeScript, so an old Node still gets JSON.
import { nodeTooOld } from "./node-check.js";

const tooOld = nodeTooOld(process.versions.node);

if (tooOld) {
  process.stdout.write(JSON.stringify(tooOld) + "\n");
  process.exit(1);
}

await import("../src/cli.ts");
