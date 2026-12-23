import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { setValue, updateUserConfig } from "../src/config.ts";
import { lintVault } from "../src/vault-lint.ts";
import { call, cycle } from "./harness.ts";
import { lth, tempDir } from "./helpers.ts";

type T = Parameters<typeof tempDir>[0];

/** A repo whose vault project holds a wiki with nothing wrong: two pages, listed, sourced and linked. */
function sound(t: T) {
  const c = cycle(t);
  const root = tempDir(t);
  const project = join(root, "lathe");

  updateUserConfig((doc) => setValue(doc, "vault", root));
  c.config("vault.project", "lathe");

  const put = (path: string, text: string) => {
    mkdirSync(dirname(join(project, path)), { recursive: true });
    writeFileSync(join(project, path), text);
  };

  put("raw/Features/6 - GitHub on the contract.md", "# 6\n");
  put("raw/Bugs/7 - Later.md", "# 7\n");
  put("wiki/forge.md", "# Forge\n\nSee [[tracker]].\n\nSources: [[7 - Later]]\nEarlier sources: [[6 - GitHub on the contract]]\n");
  put("wiki/tracker.md", "# Tracker\n\nSources: [[6 - GitHub on the contract]]\n");
  put(
    "wiki/index.md",
    "# lathe wiki\n\nOne line per page: `- [[page]] — what it answers`.\n\n- [[forge]] — Forge\n- [[tracker]] — Tracker\n",
  );
  put("wiki/log.md", "# Log\n\n- 2026-12-14 · [[a-page-since-renamed]] · [[6 - GitHub on the contract]] (new)\n");

  return { ...c, root, project, put, lint: () => call(() => lintVault(c.repo)) };
}

const CLEAN = { noSource: [], notInIndex: [], indexWithoutPage: [], brokenLinks: [], unlinkedSources: [] };

/** What a lint found, without where the wiki is. */
const found = (r: ReturnType<ReturnType<typeof sound>["lint"]>) =>
  Object.fromEntries(Object.keys(CLEAN).map((k) => [k, (r.data as Record<string, unknown>)[k]]));

test("a wiki with nothing wrong passes, its log's old names and its index's own example left alone", (t) => {
  const c = sound(t);
  const r = c.lint();

  assert.equal(r.code, 0, r.error);
  assert.equal(r.data.wiki, join(c.project, "wiki"));
  assert.equal(r.data.pages, 2);
  assert.deepEqual(found(r), CLEAN);
});

test("a page without a source is reported: no source line, one with no link, or one inside a code block", (t) => {
  const c = sound(t);

  c.put("wiki/forge.md", "# Forge\n");
  assert.deepEqual([c.lint().code, found(c.lint())], [3, { ...CLEAN, noSource: ["forge"], unlinkedSources: ["Bugs/7 - Later"] }]);

  for (const text of ["Sources: none", "Earlier sources: [[7 - Later]]", "```\nSources: [[7 - Later]]\n```"]) {
    c.put("wiki/forge.md", `# Forge\n\n${text}\n`);

    const r = c.lint();

    assert.equal(r.code, 3, text);
    assert.deepEqual(r.data.noSource, ["forge"], text);
  }
});

test("a page the index does not list, and an index line whose page does not exist, are reported", (t) => {
  const c = sound(t);

  c.put("wiki/index.md", "# lathe wiki\n\nSee [[tracker]].\n\n- [[forge]] — Forge\n- [[gone]] — Gone\n");

  const r = c.lint();

  assert.equal(r.code, 3);
  assert.deepEqual(found(r), { ...CLEAN, notInIndex: ["tracker"], indexWithoutPage: ["gone"] }, "a mention in prose lists nothing");

  // A source is no page: an index line that names one has no page.
  c.put("wiki/index.md", "- [[forge]] — Forge\n- [[tracker]] — Tracker\n- [[7 - Later]] — Later\n");
  assert.deepEqual(found(c.lint()), { ...CLEAN, indexWithoutPage: ["7 - Later"] });

  rmSync(join(c.project, "wiki", "index.md"));
  assert.deepEqual(found(c.lint()), { ...CLEAN, notInIndex: ["forge", "tracker"] }, "with no index, no page is listed");
});

test("a broken link is reported once, with its page, the index's prose and a source line's included", (t) => {
  const c = sound(t);

  c.put(
    "wiki/tracker.md",
    "# Tracker\n\n[[nowhere]] and [[nowhere|again]].\n\nSources: [[6 - GitHub on the contract]], [[99 - Missing]]\n",
  );
  c.put("wiki/index.md", "See [[lost]].\n\n- [[forge]] — Forge\n- [[tracker]] — Tracker\n");

  const r = c.lint();

  assert.equal(r.code, 3);
  assert.deepEqual(found(r), {
    ...CLEAN,
    brokenLinks: [
      { page: "index", link: "lost" },
      { page: "tracker", link: "nowhere" },
      { page: "tracker", link: "99 - Missing" },
    ],
  });
});

test("a link is followed as Obsidian writes it, and one in code is no link", (t) => {
  const c = sound(t);

  c.put("raw/Features/8 - The `lth` command.md", "# 8\n");
  c.put(
    "wiki/tracker.md",
    [
      "# Tracker",
      "[[forge|the forge]] [[forge#Traps]] [[#Tracker]] [[Forge]] [[forge.md]] [[wiki/forge]] [[index]] | [[forge\\|cell]] |",
      "[[Features/6 - GitHub on the contract]] [[lathe/raw/Bugs/7 - Later]] [[8 - The `lth` command]]",
      "`[[inline]]` ``[[a`b]]``",
      "~~~sh",
      "[[ -f x ]]",
      "```",
      "[[fenced]]",
      "~~~",
      "Sources: [[6 - GitHub on the contract]]",
    ].join("\n"),
  );

  const r = c.lint();

  assert.equal(r.code, 0, JSON.stringify(r.data));
});

test("sources no page links are listed apart, and do not make the lint fail", (t) => {
  const c = sound(t);

  c.put("raw/Features/9 - Unread.md", "# 9\n");

  const r = c.lint();

  assert.equal(r.code, 0);
  assert.deepEqual(found(r), { ...CLEAN, unlinkedSources: ["Features/9 - Unread"] });

  // The index is a map, not a page: a source only it names is still linked by none.
  c.put("wiki/index.md", "See [[9 - Unread]].\n\n- [[forge]] — Forge\n- [[tracker]] — Tracker\n");
  assert.deepEqual(found(c.lint()).unlinkedSources, ["Features/9 - Unread"]);
});

test("nothing outside the vault's project is read: a linked wiki is refused, a linked page is no page", (t) => {
  const c = sound(t);
  const outside = tempDir(t);

  writeFileSync(join(outside, "private.md"), "# Private\n\n[[a private name]]\n");
  symlinkSync(join(outside, "private.md"), join(c.project, "wiki", "private.md"));
  symlinkSync(outside, join(c.project, "wiki", "folder"));
  assert.equal(c.lint().code, 0);
  assert.equal(c.lint().data.pages, 2);

  rmSync(join(c.project, "wiki"), { recursive: true });
  symlinkSync(outside, join(c.project, "wiki"));
  assert.equal(c.lint().code, 1, "never a clean answer for a wiki it did not read");
});

test("with no vault the lint is skipped, with no wiki yet it finds nothing, and lth vault lint runs it", (t) => {
  assert.match(call(() => lintVault(cycle(t).repo)).data.skipped, /no vault/);

  const c = sound(t);

  assert.equal(lth(c.repo, c.env, "vault", "lint").code, 0);
  assert.equal(lth(c.repo, c.env, "vault", "lint", "forge").code, 1, "it takes no page");
  c.put("wiki/forge.md", "# Forge\n");

  const r = lth(c.repo, c.env, "vault", "lint");

  assert.equal(r.code, 3);
  assert.deepEqual(r.json.data.noSource, ["forge"]);

  rmSync(join(c.project, "wiki"), { recursive: true });
  assert.deepEqual([c.lint().code, c.lint().data.pages], [0, 0]);
});
