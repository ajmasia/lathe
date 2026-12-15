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

  // A bare first word is a subcommand: it must be one, never matched to the verb's other forms.
  if (first && !first.startsWith("<") && !first.startsWith("-"))
    return all.find((f) => f === `lth ${verb} ${first}` || f.startsWith(`lth ${verb} ${first} `));

  return all.find((f) => f.startsWith(`lth ${verb} `) || f === `lth ${verb}`);
}

test("every lth command a skill names is one lth has, with its flags on that same command", (t) => {
  const all = forms(t);

  for (const name of readdirSync(skills)) {
    for (const command of named(readFileSync(join(skills, name, "SKILL.md"), "utf8"))) {
      const form = formOf(all, command);

      assert.ok(form, `${name}: ${command}`);

      for (const flag of command.match(/--[a-z-]+/g) ?? [])
        assert.match(form, new RegExp(`${flag}(?![a-z-])`), `${name}: ${flag} is not a flag of ${form}`);
    }
  }
});

test("a flag a skill names on its own is a flag of some lth command", (t) => {
  const all = forms(t).join(" ");

  for (const name of readdirSync(skills)) {
    for (const m of readFileSync(join(skills, name, "SKILL.md"), "utf8").matchAll(/`(--[a-z-]+)[^`]*`/g)) {
      assert.match(all, new RegExp(`${m[1]!}(?![a-z-])`), `${name}: ${m[1]}`);
    }
  }
});

test("a flag of another command, or a subcommand lth does not have, is caught", (t) => {
  const all = forms(t);

  assert.equal(formOf(all, "lth pr merge <id>"), undefined);
  assert.equal(formOf(all, "lth work finish <id>"), undefined);
  assert.equal(formOf(all, "lth pr check <id>"), undefined, "a subcommand cut short");

  assert.ok(!formOf(all, "lth work push --approve <hash>")!.includes("--approve"));
  assert.ok(formOf(all, "lth work close <id> --approve <hash>")!.includes("--approve"));
  assert.ok(!formOf(all, "lth work start <id> --summary-file x")!.includes("--summary-file"));
});
