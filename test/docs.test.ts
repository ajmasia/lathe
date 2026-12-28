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

/** The `lth` commands a page names in its code: inline code spans and fenced blocks. */
export function commandsOf(markdown: string): string[] {
  const code = [...markdown.matchAll(/```[\s\S]*?```|`[^`\n]+`/g)].map((m) => m[0]);

  return [...new Set(code.flatMap((c) => [...c.matchAll(/(?:^|[\s`(])lth ([a-z][a-z-]*)/g)].map((m) => m[1]!)))];
}

test("every relative link in the README and the docs resolves", () => {
  for (const page of pages)
    for (const target of linksOf(text(page)))
      assert.ok(existsSync(resolve(join(root, dirname(page)), target)), `${page} links to ${target}, which does not exist`);
});

test("every lth command the docs name is in lth help", () => {
  const help = spawnSync(process.execPath, [join(root, "bin", "lth.js"), "help"], { encoding: "utf8" });
  const known = (JSON.parse(help.stdout).data.commands as { name: string }[]).map((c) => c.name);

  for (const page of pages)
    for (const command of commandsOf(text(page))) assert.ok(known.includes(command), `${page} names lth ${command}, which lth help lacks`);
});

test("every config key the configuration page lists is one lathe reads", () => {
  const source = readdirSync(join(root, "src"), { recursive: true, encoding: "utf8" })
    .filter((f) => f.endsWith(".ts"))
    .map((f) => readFileSync(join(root, "src", f), "utf8"))
    .join("\n");
  const rows = text("docs/configuration.md")
    .split("\n")
    .filter((line) => line.startsWith("| `"));
  const keys = rows.flatMap((row) => [...row.split("|")[1]!.matchAll(/`([a-z_.<>-]+)`/g)].map((m) => m[1]!));

  assert.ok(keys.length > 20, "the configuration page lists its keys in tables");

  for (const key of keys) {
    const fixed = key.split(".<")[0]!;

    assert.ok(source.includes(`"${fixed}"`), `docs/configuration.md lists ${key}, which lathe never reads`);
  }
});

test("a broken link, an unknown command and a link outside a code span are told apart", () => {
  assert.deepEqual(linksOf('[a](guide.md#x) [b](https://x.y) <img src="assets/l.svg"> [c](#top)'), ["guide.md", "assets/l.svg"]);
  assert.deepEqual(commandsOf("run `lth doctor`, then lth on your PATH\n```sh\nlth config --user set a b\n```"), ["doctor", "config"]);
});
