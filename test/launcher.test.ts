import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { nodeTooOld } from "../bin/node-check.js";

const bin = join(import.meta.dirname, "..", "bin", "lth.js");

test("review 1: the launcher refuses a Node older than 24 with a JSON answer", () => {
  assert.equal(nodeTooOld("20.11.0")?.code, 1);
  assert.match(nodeTooOld("22.17.0")?.hint ?? "", /Node 24/);
  assert.equal(nodeTooOld("24.0.0"), undefined);
  assert.equal(nodeTooOld("25.1.0"), undefined);
});

test("review 1: the launcher runs lth on a supported Node", () => {
  const r = spawnSync(process.execPath, [bin, "help"], { encoding: "utf8" });

  assert.equal(r.status, 0);
  assert.equal(JSON.parse(r.stdout).ok, true);
});
