import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { lth, tempDir } from "./helpers.ts";

const skills = join(import.meta.dirname, "..", "skills");

/** Every `lth …` a skill names in inline code. */
const named = (text: string) => [...text.matchAll(/`(lth [^`]+)`/g)].map((m) => m[1]!);

/** The usage forms of every command, one per `|` alternative: `lth work push [--force]`, … */
const forms = (t: Parameters<typeof tempDir>[0]) =>
  (lth(tempDir(t), { PATH: process.env.PATH }, "help").json.data.commands as { usage: string }[]).flatMap((c) =>
    c.usage.split(/ \| (?=lth )/),
  );

/** The usage form a skill's command belongs to: its command and first word (a subcommand, unless an argument or a flag). */
function formOf(all: string[], command: string) {
  const [, verb, first] = command.split(" ");
  const sub = all.find((f) => first && !first.startsWith("<") && !first.startsWith("-") && f.startsWith(`lth ${verb} ${first}`));

  return sub ?? all.find((f) => f.startsWith(`lth ${verb} `) || f === `lth ${verb}`);
}

test("every lth command a skill names is one lth has, with its flags on that same command", (t) => {
  const all = forms(t);

  for (const name of readdirSync(skills)) {
    for (const command of named(readFileSync(join(skills, name, "SKILL.md"), "utf8"))) {
      const form = formOf(all, command);

      assert.ok(form, `${name}: ${command}`);

      for (const flag of command.match(/--[a-z-]+/g) ?? []) assert.ok(form.includes(flag), `${name}: ${flag} is not a flag of ${form}`);
    }
  }
});

test("a flag of another command is caught", (t) => {
  const all = forms(t);

  assert.ok(!formOf(all, "lth work push --approve <hash>")!.includes("--approve"));
  assert.ok(formOf(all, "lth work close <id> --approve <hash>")!.includes("--approve"));
  assert.ok(!formOf(all, "lth work start <id> --summary-file x")!.includes("--summary-file"));
});
