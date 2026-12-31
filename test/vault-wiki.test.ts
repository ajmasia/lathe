import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setValue, updateUserConfig } from "../src/config.ts";
import { addSource, initVault, wikiPage } from "../src/vault-wiki.ts";
import { call, cycle } from "./harness.ts";
import { lth, tempDir } from "./helpers.ts";

type T = Parameters<typeof tempDir>[0];

const SECRET = `ghp_${"a1B2c3D4e5".repeat(4).slice(0, 36)}`;

/** A repo with a vault set, its project `lathe`, a task note in raw/Features and a scratch folder for bodies. */
function vaulted(t: T) {
  const c = cycle(t);
  const root = tempDir(t);
  const project = join(root, "lathe");
  const scratch = tempDir(t);

  updateUserConfig((doc) => setValue(doc, "vault", root));
  c.config("vault.project", "lathe");
  mkdirSync(join(project, "raw", "Features"), { recursive: true });
  writeFileSync(join(project, "raw", "Features", "6 - GitHub on the contract.md"), "# 6\n");
  writeFileSync(join(project, "raw", "Features", "7 - Later.md"), "# 7\n");

  const body = (text: string) => {
    const file = join(scratch, `body-${Math.random().toString(36).slice(2)}.md`);

    writeFileSync(file, text);

    return file;
  };

  const wiki = (page: string, file: string, summary: string, source: string, approve?: string) =>
    call(() => wikiPage(c.repo, c.home, page, { file, summary, source, approve }));

  /** The page previewed, then written with the hash of its preview. */
  const write = (page: string, text: string, summary: string, source: string) => {
    const file = body(text);
    const preview = wiki(page, file, summary, source);

    assert.equal(preview.code, 3, preview.error);

    const r = wiki(page, file, summary, source, preview.data.hash);

    assert.equal(r.code, 0, r.error);

    return { preview, r };
  };

  const read = (...parts: string[]) => readFileSync(join(project, ...parts), "utf8");

  return { ...c, root, project, body, wiki, write, read };
}

test("lth vault init writes the project's schema once, and never overwrites it", (t) => {
  const c = vaulted(t);
  const first = call(() => initVault(c.repo));

  assert.equal(first.code, 0);
  assert.deepEqual(first.data, { schema: join(c.project, "AGENTS.md"), written: true });

  const schema = c.read("AGENTS.md");

  for (const part of ["raw/", "wiki/", "Sources", "Earlier sources", "- [[page]] — ", "(new|updated)"])
    assert.ok(schema.includes(part), part);

  assert.match(schema.split("\n").slice(0, 4).join(" "), /guide to the project's wiki.*not the repo's instructions/);

  writeFileSync(join(c.project, "AGENTS.md"), "my own schema\n");

  assert.deepEqual(call(() => initVault(c.repo)).data, { schema: join(c.project, "AGENTS.md"), written: false });
  assert.equal(c.read("AGENTS.md"), "my own schema\n");
});

test("a wiki page is written only after its preview, with its source, an index line and a log line", (t) => {
  const c = vaulted(t);
  const file = c.body("# Forge\n\nHow the forge works.\n");
  const preview = c.wiki("forge", file, "How the forge works", "6 - GitHub on the contract");

  assert.equal(preview.code, 3);
  assert.equal(preview.data.status, "new");
  assert.match(preview.data.text, /How the forge works\.\n\nSources: \[\[6 - GitHub on the contract\]\]\n$/);
  assert.ok(!existsSync(join(c.project, "wiki", "forge.md")), "nothing written by the preview");
  assert.equal(
    c.wiki("forge", file, "How the forge works", "6 - GitHub on the contract", "0".repeat(64)).code,
    3,
    "a wrong hash writes nothing",
  );
  assert.ok(!existsSync(join(c.project, "wiki", "forge.md")));

  const r = c.wiki("forge", file, "How the forge works", "6 - GitHub on the contract", preview.data.hash);

  assert.equal(r.code, 0);
  assert.equal(c.read("wiki", "forge.md"), preview.data.text);
  assert.match(c.read("wiki", "index.md"), /^- \[\[forge\]\] — How the forge works$/m);
  assert.match(c.read("wiki", "log.md"), /^- \d{4}-\d\d-\d\d · \[\[forge\]\] · \[\[6 - GitHub on the contract\]\] \(new\)$/m);
});

test("an updated page takes its new source, moves the earlier ones to Earlier sources, and its index line is replaced", (t) => {
  const c = vaulted(t);

  writeFileSync(join(c.project, "raw", "Features", "5 - Before.md"), "# 5\n");
  mkdirSync(join(c.project, "wiki"), { recursive: true });
  writeFileSync(join(c.project, "wiki", "index.md"), "# lathe wiki\n\n- [[other]] — Something else\n- [[forge]] — Old line\n");
  c.write("forge", "# Forge\n\nOld.\n", "Old line", "6 - GitHub on the contract");
  // Earlier sources the page already had are kept behind the new ones.
  writeFileSync(join(c.project, "wiki", "forge.md"), `${c.read("wiki", "forge.md")}Earlier sources: [[5 - Before]]\n`);

  const { preview } = c.write(
    "forge",
    "# Forge\n\nNew.\n\nSources: [[6 - GitHub on the contract]]\n",
    "How the forge works now",
    "7 - Later",
  );

  assert.equal(preview.data.status, "updated");

  const page = c.read("wiki", "forge.md");

  assert.match(page, /New\.\n\nSources: \[\[7 - Later\]\]\nEarlier sources: \[\[6 - GitHub on the contract\]\], \[\[5 - Before\]\]\n$/);
  assert.equal(page.match(/^(Earlier sources|Sources):/gm)?.length, 2, "one Sources line and one Earlier sources line");

  const index = c.read("wiki", "index.md");

  assert.equal(index, "# lathe wiki\n\n- [[other]] — Something else\n- [[forge]] — How the forge works now\n");
  assert.match(c.read("wiki", "log.md"), /\[\[forge\]\] · \[\[7 - Later\]\] \(updated\)\n$/);
  assert.equal(
    c
      .read("wiki", "log.md")
      .split("\n")
      .filter((l) => l.startsWith("- ")).length,
    2,
    "appended, never rewritten",
  );

  // Approved again, the same page changes nothing and logs nothing.
  const logged = c.read("wiki", "log.md");
  const same = c.wiki("forge", c.body("# Forge\n\nNew.\n"), "How the forge works now", "7 - Later", preview.data.hash);

  assert.equal(same.data.status, "unchanged");
  assert.equal(c.read("wiki", "forge.md"), page);
  assert.equal(c.read("wiki", "log.md"), logged);
});

test("lth vault wiki refuses a page name that is not a slug, a source that is not in raw/, and text with a secret", (t) => {
  const c = vaulted(t);
  const file = c.body("# Page\n");

  for (const page of ["index", "log"]) assert.equal(c.wiki(page, file, "line", "6 - GitHub on the contract").code, 1, page);

  for (const page of ["../escape", "Forge", "a/b", "a b", "", "-x", "x.md"]) {
    const r = c.wiki(page, file, "line", "6 - GitHub on the contract");

    assert.equal(r.code, 1, page);
    assert.match(r.error ?? "", /slug/, page);
  }

  writeFileSync(join(c.root, "outside.md"), "# outside\n");

  for (const source of ["99 - Missing", "../../outside", "../outside.md", "/etc/passwd", ""]) {
    const r = c.wiki("forge", file, "line", source);

    assert.equal(r.code, 1, source);
    assert.match(r.error ?? "", /raw\//, source);
  }

  mkdirSync(join(c.project, "raw", "Research"), { recursive: true });
  writeFileSync(join(c.project, "raw", "Research", "7 - Later.md"), "# 7, again\n");

  const twice = c.wiki("forge", file, "line", "7 - Later");

  assert.equal(twice.code, 1, "a name two notes share is not one source");

  const byPath = c.wiki("forge", file, "line", "Research/7 - Later");

  assert.equal(byPath.code, 3, "named by its path, it is");
  assert.match(byPath.data.text, /Sources: \[\[Research\/7 - Later\]\]/, "and linked by its path, as its name is shared");

  assert.equal(c.wiki("forge", file, "a\nsecond line", "6 - GitHub on the contract").code, 1, "a summary is one line");
  assert.equal(c.wiki("forge", c.body(`# Page\n\n${SECRET}\n`), "line", "6 - GitHub on the contract").code, 1);
  assert.equal(c.wiki("forge", file, "line", "Features/6 - GitHub on the contract.md").code, 3, "a path inside raw/ is a source");
  assert.ok(!existsSync(join(c.project, "wiki")), "nothing written");
});

test("a source is taken as its wiki link names it, a title that ends in .md too, as the lint follows it", (t) => {
  const c = vaulted(t);

  const put = (...parts: string[]) => {
    mkdirSync(join(c.project, "raw", ...parts.slice(0, -1)), { recursive: true });
    writeFileSync(join(c.project, "raw", ...parts), "# note\n");
  };

  const file = c.body("# Page\n");

  /** The link the page cites for a source, or the refusal's code. */
  const cited = (source: string) => {
    const r = c.wiki("forge", file, "line", source);

    return r.code === 3 ? /^Sources: \[\[(.*)\]\]$/m.exec(r.data.text)?.[1] : r.code;
  };

  put("Features", "12 - Rewrite AGENTS.md.md");

  for (const source of [
    "12 - Rewrite AGENTS.md",
    "[[12 - Rewrite AGENTS.md]]",
    "12 - Rewrite AGENTS.md.md",
    "Features/12 - Rewrite AGENTS.md",
    "12 - rewrite agents.md",
  ])
    assert.equal(cited(source), "12 - Rewrite AGENTS.md", source);

  assert.equal(cited("7 - Later.md"), "7 - Later", "a name with its .md");
  assert.equal(cited("12 - Rewrite AGENTS"), 1, "no note has that name");
  assert.equal(cited("99 - Missing.md"), 1);

  // With a note named each way, the link's name is the one whose title ends in .md; the other is named without it.
  put("Features", "12 - Rewrite AGENTS.md");
  assert.equal(cited("12 - Rewrite AGENTS.md"), "12 - Rewrite AGENTS.md");
  assert.equal(cited("Features/12 - Rewrite AGENTS.md"), "12 - Rewrite AGENTS.md");
  assert.equal(cited("12 - Rewrite AGENTS"), "12 - Rewrite AGENTS");

  // A path inside raw/ names its own note, though it also ends another's, and the page's link leads to it alone.
  put("Research", "7 - Later.md");
  put("Old", "Research", "7 - Later.md");
  assert.equal(cited("Research/7 - Later"), "raw/Research/7 - Later");
  assert.equal(cited("Old/Research/7 - Later.md"), "Old/Research/7 - Later");
});

test("lth vault source adds a source to raw/Research or raw/Decisions, never overwriting", (t) => {
  const c = vaulted(t);
  const r = call(() => addSource(c.repo, c.home, "Karpathy's LLM wiki", { file: c.body("# The idea\n") }));

  assert.equal(r.code, 0);
  assert.equal(r.data.source, join(c.project, "raw", "Research", "Karpathy's LLM wiki.md"));
  assert.equal(c.read("raw", "Research", "Karpathy's LLM wiki.md"), "# The idea\n");

  const decision = call(() => addSource(c.repo, c.home, "a/b", { file: c.body("# D\n"), kind: "decision" }));

  assert.equal(decision.data.source, join(c.project, "raw", "Decisions", "a b.md"), "a name is never a path");

  const again = call(() => addSource(c.repo, c.home, "Karpathy's LLM wiki", { file: c.body("# Other\n") }));

  assert.equal(again.code, 3);
  assert.equal(c.read("raw", "Research", "Karpathy's LLM wiki.md"), "# The idea\n");
  assert.equal(
    call(() => addSource(c.repo, c.home, "7 - later", { file: c.body("# 7\n"), kind: "decision" })).code,
    1,
    "named as a task's note",
  );
  assert.equal(
    call(() => addSource(c.repo, c.home, "karpathy's llm wiki", { file: c.body("# x\n"), kind: "decision" })).code,
    3,
    "a name raw/ has",
  );
  assert.equal(call(() => addSource(c.repo, c.home, "x", { file: c.body("# x\n"), kind: "bug" })).code, 1);

  for (const kind of ["constructor", "toString", "__proto__"])
    assert.match(call(() => addSource(c.repo, c.home, "z", { file: c.body("# z\n"), kind })).error ?? "", /research or a decision/, kind);
  assert.equal(call(() => addSource(c.repo, c.home, "y", { file: c.body(`${SECRET}\n`) })).code, 1);
  assert.ok(!existsSync(join(c.project, "raw", "Research", "y.md")));
});

test("with no vault set, each vault command is skipped and says so", (t) => {
  const c = cycle(t);
  const file = join(tempDir(t), "b.md");

  writeFileSync(file, "# x\n");

  for (const r of [
    call(() => initVault(c.repo)),
    call(() => wikiPage(c.repo, c.home, "forge", { file, summary: "s", source: "6" })),
    call(() => addSource(c.repo, c.home, "x", { file })),
  ]) {
    assert.equal(r.code, 0);
    assert.match(r.data.skipped, /no vault/);
  }
});

test("lth vault runs its commands from the command line", (t) => {
  const c = vaulted(t);
  const r = lth(c.repo, c.env, "vault", "init");

  assert.equal(r.code, 0);
  assert.equal(r.json.data.written, true);

  const preview = lth(c.repo, c.env, "vault", "wiki", "forge", "--body-file", c.body("# F\n"), "--summary", "F", "--source", "7 - Later");

  assert.equal(preview.code, 3);
  assert.match(preview.json.hint ?? "", /--approve [0-9a-f]{64}/);
  assert.equal(lth(c.repo, c.env, "vault", "source", "S", "--body-file", c.body("# S\n"), "--kind", "research").code, 0);
  assert.equal(lth(c.repo, c.env, "vault", "nothing").code, 1);
});

test("nothing is written through a link in the vault: a page, the index, the log, a source's folder or the schema", (t) => {
  const c = vaulted(t);
  const outside = join(tempDir(t), "dotfile");

  writeFileSync(outside, "mine\n");
  mkdirSync(join(c.project, "wiki"));

  for (const name of ["forge.md", "index.md", "log.md"]) {
    symlinkSync(outside, join(c.project, "wiki", name));

    const preview = c.wiki("forge", c.body("# F\n"), "F", "7 - Later");

    assert.equal(preview.code, 1, name);
    assert.match(preview.error ?? "", /is a link/, name);
    assert.ok(!preview.data?.hash, name);
    rmSync(join(c.project, "wiki", name));
  }

  symlinkSync(tempDir(t), join(c.project, "raw", "Research"));
  assert.equal(call(() => addSource(c.repo, c.home, "S", { file: c.body("# S\n") })).code, 1);
  symlinkSync(outside, join(c.project, "AGENTS.md"));
  assert.equal(call(() => initVault(c.repo)).code, 1);
  assert.equal(readFileSync(outside, "utf8"), "mine\n");
});
