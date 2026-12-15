import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { lth, tempDir } from "./helpers.ts";

const skills = join(import.meta.dirname, "..", "skills");

/** Every `lth …` a skill names in inline code. */
const named = (text: string) => [...text.matchAll(/`(lth [^`]+)`/g)].map((m) => m[1]!);

test("every lth command a skill names is one lth has, with its words in the right place", (t) => {
  const usages = (lth(tempDir(t), { PATH: process.env.PATH }, "help").json.data.commands as { usage: string }[])
    .map((c) => c.usage)
    .join(" | ");

  for (const name of readdirSync(skills)) {
    for (const command of named(readFileSync(join(skills, name, "SKILL.md"), "utf8"))) {
      // The command and its first word (a subcommand, or an argument in angle brackets) must be in a usage line.
      const [, verb, first] = command.split(" ");
      const head = first && !first.startsWith("<") && !first.startsWith("-") ? `lth ${verb} ${first}` : `lth ${verb}`;

      assert.ok(usages.includes(head), `${name}: ${command}`);

      for (const flag of command.match(/--[a-z-]+/g) ?? []) assert.ok(usages.includes(flag), `${name}: ${flag} in ${command}`);
    }
  }
});
