import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const pages = [
  "README.md",
  ...readdirSync(join(root, "docs"))
    .filter((f) => f.endsWith(".md"))
    .map((f) => `docs/${f}`),
];
const text = (page: string) => readFileSync(join(root, page), "utf8");

/** The relative targets a page links to: markdown links, and `src` or `srcset` in its HTML. */
export function linksOf(markdown: string): string[] {
  const targets = [
    ...[...markdown.matchAll(/\]\(([^)\s]+)\)/g)].map((m) => m[1]!),
    ...[...markdown.matchAll(/\b(?:src|srcset|href)="([^"]+)"/g)].map((m) => m[1]!),
  ];

  return targets.filter((t) => !/^[a-z]+:/i.test(t) && !t.startsWith("#")).map((t) => t.split("#")[0]!);
}

/** The `lth` commands a page names in its code (inline code spans and fenced blocks), each with its subcommand if any. */
export function commandsOf(markdown: string): string[] {
  const code = [...markdown.matchAll(/```[\s\S]*?```|`[^`\n]+`/g)].map((m) => m[0]);
  const named = code.flatMap((c) =>
    [...c.matchAll(/(?:^|[\s`(])lth ((?:--user )?[a-z][a-z-]*)(?: (?:--user )?([a-z][a-z-]*))?/g)].map((m) =>
      [m[1]!.replace("--user ", ""), m[2]].filter(Boolean).join(" "),
    ),
  );

  return [...new Set(named)];
}

test("every relative link in the README and the docs resolves", () => {
  for (const page of pages)
    for (const target of linksOf(text(page)))
      assert.ok(existsSync(resolve(join(root, dirname(page)), target)), `${page} links to ${target}, which does not exist`);
});

test("every lth command and subcommand the docs name is in lth help", () => {
  const help = spawnSync(process.execPath, [join(root, "bin", "lth.js"), "help"], { encoding: "utf8" });
  const known = JSON.parse(help.stdout).data.commands as { name: string; usage: string }[];

  for (const page of pages)
    for (const named of commandsOf(text(page))) {
      const [name, sub] = named.split(" ");
      const command = known.find((c) => c.name === name);

      assert.ok(command, `${page} names lth ${name}, which lth help lacks`);

      // A word after the command is a subcommand only where the usage gives the command subcommands.
      if (sub && new RegExp(`lth ${name} (--user )?[a-z]`).test(command.usage))
        assert.match(command.usage, new RegExp(`lth ${name} (--user )?${sub}\\b`), `${page} names lth ${named}, which lth help lacks`);
    }
});

test("every config key the configuration page lists is one lathe reads", () => {
  // src/setup.ts only proposes keys to save: a key named there alone is never read.
  const source = readdirSync(join(root, "src"), { recursive: true, encoding: "utf8" })
    .filter((f) => f.endsWith(".ts") && f !== "setup.ts")
    .map((f) => readFileSync(join(root, "src", f), "utf8"))
    .join("\n");
  const keys = text("docs/configuration.md")
    .split("\n")
    .filter((line) => line.startsWith("| `"))
    .flatMap((row) => [...row.split("|")[1]!.matchAll(/`([a-z0-9_.<>-]+)`/g)].map((m) => m[1]!));

  assert.ok(keys.includes("risk.tier2") && keys.length > 20, "the configuration page lists its keys in tables");

  for (const key of keys) {
    // `clickup.statuses.<step>` is read through its prefix; `<what>.timeout` through a template.
    const read = key.startsWith("<")
      ? source.includes(`}${key.slice(key.indexOf(">") + 1)}\``)
      : source.includes(`"${key.split(".<")[0]}"`);

    assert.ok(read, `docs/configuration.md lists ${key}, which lathe never reads`);
  }
});

test("a broken link, an unknown command and a link outside a code span are told apart", () => {
  assert.deepEqual(linksOf('[a](guide.md#x) [b](https://x.y) <img src="assets/l.svg"> [c](#top)'), ["guide.md", "assets/l.svg"]);
  assert.deepEqual(commandsOf("run `lth doctor`, then lth on your PATH\n```sh\nlth config --user set a b\n```"), ["doctor", "config set"]);
});
