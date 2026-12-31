import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { sharedReport, setting } from "../src/shared.ts";
import { scanFiles } from "../src/publish.ts";
import { vault } from "../src/vault.ts";
import { lintVault } from "../src/vault-lint.ts";
import { branchNote } from "../src/vault-repo.ts";
import { call, REPO_ID } from "./harness.ts";
import { git, tempDir } from "./helpers.ts";
import { namesOf, PAGES, project, state } from "./harness-upgrade.ts";

test("before the user's yes every file and setting is shown, and nothing changes", (t) => {
  const c = project(t);
  const before = state(c);
  const all = c.run();

  assert.equal(all.code, 3);
  assert.equal(all.data.wiki, c.old);
  assert.ok(Object.keys(PAGES).every((f) => all.data.files.includes(f.startsWith(".obsidian") ? ".obsidian" : f)));
  assert.ok(["commands.lint", "language"].every((k) => namesOf(all.data.settings).includes(k)));
  assert.ok(!namesOf(all.data.settings).some((k) => /approvals|vault/.test(k)));
  assert.deepEqual(namesOf(all.data.notShared), ["env.test_data"]);

  const repo = c.run({ place: "repo" });

  assert.equal(repo.code, 3);
  assert.ok(repo.data.files.includes("docs/wiki/wiki/prices.md"));
  assert.ok(repo.data.files.includes("docs/wiki/lathe.yaml"));
  assert.deepEqual(repo.data.leftOut, [".obsidian"]);
  assert.doesNotMatch(JSON.stringify([all, repo]), /in the safe/);

  const folder = c.run({ place: join(tempDir(t), "wiki") });

  assert.ok(folder.data.files.includes("wiki/prices.md"));
  assert.ok(folder.data.takenOut.includes("language"));
  assert.equal(c.run({ place: "keep" }).code, 3);
  assert.equal(c.run({ place: "repo", approve: "0".repeat(64) }).code, 3);
  assert.equal(state(c), before);
});

test("into the repo: the old wiki stays in use until the branch is merged, then a second run changes over and a third finds nothing", (t) => {
  for (const squash of [false, true]) {
    const c = project(t);

    c.mine("git.pr_title", "[{ticket}] {summary}");
    writeFileSync(join(c.repo, "in progress.txt"), "mine\n");

    const status = c.g("status", "--porcelain");
    const { branch } = c.yes({ place: "repo" }).data;

    assert.equal(c.g("status", "--porcelain"), status, "the checkout is not touched");
    assert.equal((vault(c.repo) as { project: string }).project, c.old);
    assert.equal(c.own("language"), "es");
    assert.equal(c.run().data.branch, branch, "it waits for its pull request");

    assert.equal(c.inBranch(branch, "raw/Bugs/2 - A price.md"), PAGES["raw/Bugs/2 - A price.md"]!.trim());
    assert.equal(c.inBranch(branch, "AGENTS.md"), PAGES["AGENTS.md"]!.trim(), "the wiki's own schema is kept");
    assert.match(c.inBranch(branch, "lathe.yaml"), /^repo: .*\n(.*\n)*language: es/);
    assert.doesNotMatch(c.inBranch(branch, "lathe.yaml"), /approvals|test_data|vault/);
    assert.equal(c.g("ls-tree", "-r", "--name-only", branch, "docs/wiki/.obsidian", "docs/wiki/wiki/index.md"), "");

    c.merge(branch, squash);
    // Theirs no longer is what the team shares.
    c.mine("git.pr_title", "{summary}");

    const over = c.yes();

    assert.equal(over.code, 0, over.error);
    assert.equal(over.data.mayRemove, c.old);
    assert.ok(existsSync(join(c.old, "wiki/prices.md")), "no file is removed");
    assert.equal((vault(c.repo) as { root?: string }).root, c.repo);
    assert.equal(c.own("language"), undefined);
    assert.equal(setting(c.repo, "language"), "es");
    assert.equal(c.own("approvals"), "all");
    assert.equal(c.own("env.test_data"), "ana, in the safe");
    assert.equal(c.own("git.pr_title"), "{summary}", "one that differs stays");
    assert.equal(c.own("commands.lint"), undefined);
    assert.equal(setting(c.repo, "commands.lint"), "npm run lint", "their own command asks nothing again");
    assert.deepEqual(sharedReport(c.repo)!.pending, []);

    const before = state(c);
    const last = c.run();

    assert.equal(last.code, 0);
    assert.equal(last.data.upToDate, true);
    assert.equal(last.data.mayRemove, c.old);
    assert.equal(state(c), before);

    // Its pages, sources and links, as the wiki's own check reads them.
    c.g("switch", "-q", "--detach", "refs/remotes/origin/main");
    assert.equal(lintVault(c.repo).code, 0, JSON.stringify(lintVault(c.repo)));
    assert.match(readFileSync(join(c.repo, "docs/wiki/wiki/index.md"), "utf8"), /how prices work\n.*how stock works/);
    assert.match(readFileSync(join(c.repo, "docs/wiki/wiki/log.md"), "utf8"), /\[\[prices\]\]/);
  }
});

test("a page changed in the old place meanwhile goes on another branch, and the repo's own later change is not undone", (t) => {
  const c = project(t);
  const { branch } = c.yes({ place: "repo" }).data;

  c.merge(branch);

  // The repo changed a page after the merge: the old place's text of it is only older.
  c.g("switch", "-q", "-C", "later", "refs/remotes/origin/main");
  writeFileSync(join(c.repo, "docs/wiki/wiki/prices.md"), "# Prices\n\nNew in the repo.\n");
  c.g("commit", "-qam", "later");
  c.g("update-ref", "refs/remotes/origin/main", "HEAD");
  c.g("switch", "-q", "main");

  c.put("wiki/stock.md", "# Stock\n\nNew in the old place.\n");
  c.put("raw/Features/3 - Returns.md", "# Returns\n");

  const preview = c.run();

  assert.deepEqual(preview.data.files.sort(), ["docs/wiki/raw/Features/3 - Returns.md", "docs/wiki/wiki/stock.md"]);

  const over = c.run({ approve: preview.data.hash });

  assert.equal(over.code, 0, over.error);
  assert.notEqual(over.data.branch, branch);
  assert.equal(over.data.mayRemove, undefined, "the old place still holds what the base lacks");
  assert.equal((vault(c.repo) as { root?: string }).root, c.repo);
  assert.deepEqual(c.run().data.waits, [over.data.branch]);

  c.merge(over.data.branch);
  assert.match(c.g("show", "refs/remotes/origin/main:docs/wiki/wiki/prices.md"), /New in the repo/);
  assert.match(c.g("show", "refs/remotes/origin/main:docs/wiki/wiki/stock.md"), /New in the old place/);
  assert.equal(c.run().data.mayRemove, c.old);
});

test("a page changed on both sides conflicts in its pull request: neither text wins unseen", (t) => {
  const c = project(t);

  c.merge(c.yes({ place: "repo" }).data.branch);
  c.g("switch", "-q", "-C", "later", "refs/remotes/origin/main");
  writeFileSync(join(c.repo, "docs/wiki/wiki/stock.md"), "# Stock\n\nNew in the repo.\n");
  c.g("commit", "-qam", "later");
  c.g("update-ref", "refs/remotes/origin/main", "HEAD");
  c.put("wiki/stock.md", "# Stock\n\nNew in the old place.\n");

  const { branch } = c.yes().data;

  assert.throws(() => c.g("merge", "-q", branch), /merge/);
  assert.match(readFileSync(join(c.repo, "docs/wiki/wiki/stock.md"), "utf8"), /New in the repo[^]*New in the old place/);
});

test("to another folder: a whole copy with its links, in use at once; kept where it is, only the settings are added", (t) => {
  const c = project(t);
  const to = join(tempDir(t), "bookshop");

  assert.equal(c.yes({ place: to, leave: ["language"] }).code, 0);
  assert.equal((vault(c.repo) as { project: string }).project, to);

  for (const path of Object.keys(PAGES).filter((p) => !/prices.md|stock.md/.test(p)))
    assert.equal(readFileSync(join(to, path), "utf8"), PAGES[path], path);

  assert.match(readFileSync(join(to, "wiki/prices.md"), "utf8"), /\[\[wiki\/stock\|the stock\]\] and \[\[stock\]\]/);
  assert.equal(lintVault(c.repo).code, 0, JSON.stringify(lintVault(c.repo)));
  assert.equal(c.own("language"), "es", "one the user did not share stays theirs");
  assert.equal(c.own("commands.lint"), undefined);
  assert.equal(setting(c.repo, "commands.lint"), "npm run lint");
  assert.equal(c.run().data.upToDate, true);
  assert.equal(c.run().data.mayRemove, c.old);

  const k = project(t);
  const before = readdirSync(k.old).sort();

  assert.equal(k.yes({ place: "keep", share: ["env.test_data"] }).code, 0);
  assert.deepEqual(readdirSync(k.old).sort(), [...before, "lathe.yaml"].sort());
  assert.match(readFileSync(join(k.old, "lathe.yaml"), "utf8"), /in the safe/);
  assert.equal(setting(k.repo, "language"), "es");
  assert.equal(k.run().data.upToDate, true);
});

test("a page the pull request's review changed or took out is told, and its old text never comes back", (t) => {
  const c = project(t);
  const { branch } = c.yes({ place: "repo" }).data;

  c.g("switch", "-q", branch);
  writeFileSync(join(c.repo, "docs/wiki/wiki/stock.md"), "# Stock\n\nReviewed.\n");
  c.g("rm", "-q", "docs/wiki/raw/Features/1 - A shop.md");
  c.g("commit", "-qam", "reviewed");
  c.g("switch", "-q", "main");

  const reviewed = c.g("rev-parse", branch);

  // Changed on the forge: the branch here is as lathe left it, and looks as one never merged.
  c.g("branch", "-q", "-f", branch, `${reviewed}~1`);
  c.merge(reviewed, true);
  assert.equal(c.run().data.branch, branch);
  assert.equal(c.run().data.hash, undefined);
  assert.match(c.run().hint!, /delete the branch/);
  assert.equal((vault(c.repo) as { project: string }).project, c.old);
  c.g("branch", "-q", "-D", branch);

  const over = c.yes();

  assert.equal(over.data.branch, undefined);
  assert.deepEqual(over.data.onlyThere.sort(), ["raw/Features/1 - A shop.md", "wiki/stock.md"]);
  assert.equal(c.run().data.upToDate, true);
});

test("with only the team's settings in the repo the user is asked for the place, and the old wiki stays in use until its own merge", (t) => {
  const c = project(t);

  mkdirSync(join(c.repo, "docs/wiki"), { recursive: true });
  c.commit("docs/wiki/lathe.yaml", `repo: ${REPO_ID}\nlanguage: fr\n`);
  c.g("update-ref", "refs/remotes/origin/main", "HEAD");
  assert.equal(c.run().data.hash, undefined);

  const { branch } = c.yes({ place: "repo" }).data;

  assert.equal((vault(c.repo) as { project: string }).project, c.old);
  assert.match(c.inBranch(branch, "lathe.yaml"), /language: fr/, "the team's file is not written over");
  assert.match(c.inBranch(branch, "wiki/stock.md"), /Stock/);
  c.merge(branch);
  assert.equal(c.yes().code, 0);
  assert.equal(c.own("language"), "es", "theirs differs, and stays");

  c.put("wiki/stock.md", "# Stock\n\nLater.\n");
  c.merge(c.yes().data.branch);
  assert.match(c.g("show", "refs/remotes/origin/main:docs/wiki/wiki/stock.md"), /Later/, "nothing conflicts");
});

test("an image named by the wiki's folder is relinked, and a page changed later has its links out named", (t) => {
  const c = project(t);

  mkdirSync(join(c.notes, "other"));
  writeFileSync(join(c.notes, "other/taxes.md"), "# Taxes\n");
  c.put("wiki/stock.md", "![[shop/raw/img/shelf.png]]\n");

  const { branch } = c.yes({ place: "repo" }).data;

  assert.equal(c.inBranch(branch, "wiki/stock.md"), "![[raw/img/shelf.png]]");
  c.merge(branch);
  c.put("wiki/stock.md", "[[other/taxes]]\n");
  assert.deepEqual(c.run().data.brokenLinks, [{ file: "wiki/stock.md", link: "other/taxes" }]);
});

test("Obsidian's folder and a history of the wiki's own stay out of the repo, and go to another folder as they are", (t) => {
  const c = project(t);
  const to = join(tempDir(t), "bookshop");
  const inWiki = (dir: string, ...args: string[]) => git(dir, c.env, ...args);

  symlinkSync(c.home, join(c.old, ".obsidian/theme"));
  inWiki(c.old, "init", "-q");
  inWiki(c.old, "add", "wiki");
  inWiki(c.old, "commit", "-q", "-m", "notes");
  inWiki(c.old, "gc", "-q");
  assert.ok(c.run().data.files.includes("wiki/stock.md"));
  assert.deepEqual(c.run({ place: "repo" }).data.leftOut, [".git", ".obsidian"]);
  assert.equal(c.yes({ place: to }).code, 0);
  assert.equal(inWiki(to, "log", "--format=%s"), "notes");
  assert.ok(existsSync(join(to, ".obsidian/theme")));
});

/** A colleague's wiki of the same project, merged into the base. */
function theirs(c: ReturnType<typeof project>): void {
  c.g("switch", "-q", "-C", "theirs", "refs/remotes/origin/main");

  for (const [path, text] of Object.entries({ "lathe.yaml": `repo: ${REPO_ID}\n`, "wiki/stock.md": "# Stock\n\nTheirs.\n" })) {
    mkdirSync(dirname(join(c.repo, "docs/wiki", path)), { recursive: true });
    writeFileSync(join(c.repo, "docs/wiki", path), text);
  }

  c.g("add", "docs");
  c.g("commit", "-q", "-m", "theirs");
  c.g("update-ref", "refs/remotes/origin/main", "HEAD");
  c.g("switch", "-q", "main");
}

test("a wiki in the repo that did not come from the user's stops it, before their own copy or after, and nothing changes", (t) => {
  for (const copied of [false, true]) {
    const c = project(t);
    const branch = copied ? c.yes({ place: "repo" }).data.branch : undefined;

    theirs(c);

    const before = state(c);
    const plain = c.run();

    assert.equal(plain.data.hash, undefined);
    assert.ok(plain.data.onlyYours.includes("wiki/stock.md"));
    assert.equal(c.run({ place: "repo" }).data.hash, undefined);
    assert.match(c.run({ place: "repo" }).error!, /never mixes two wikis/);
    assert.equal(state(c), before);

    // Also with their own branch given up.
    if (branch) c.g("branch", "-q", "-D", branch);

    assert.match(c.run({ place: "repo" }).error!, /never mixes two wikis/);
    assert.equal(c.run().data.mayRemove, undefined);
    assert.equal((vault(c.repo) as { project: string }).project, c.old);

    assert.equal(c.yes({ place: "keep" }).code, 0);
    assert.equal(c.run().data.upToDate, true);
  }
});

test("a page the review changed and the old folder too is left to the user, its index as well: what was taken out never comes back", (t) => {
  for (const squash of [false, true]) {
    const c = project(t);

    c.put("wiki/stock.md", "# Stock\n\nFor Acme Ltd.\n");

    const { branch } = c.yes({ place: "repo" }).data;

    c.g("switch", "-q", branch);
    writeFileSync(join(c.repo, "docs/wiki/wiki/stock.md"), "# Stock\n");
    writeFileSync(join(c.repo, "docs/wiki/wiki/.entries/0-index.md"), "# shop wiki\n\n- [[stock]] — how stock works\n");
    c.g("commit", "-qam", "reviewed");
    c.g("switch", "-q", "main");
    c.merge(branch, squash);
    c.g("branch", "-q", "-D", branch);

    c.put("wiki/stock.md", "# Stock\n\nFor Acme Ltd.\n\nLater.\n");
    c.put("wiki/index.md", `${PAGES["wiki/index.md"]}- [[returns]] — how returns work\n`);
    c.put("wiki/returns.md", "# Returns\n");

    const byHand = ["wiki/.entries/0-index.md", "wiki/stock.md"];

    assert.deepEqual(c.run().data.byHand.sort(), byHand);
    assert.deepEqual(c.run().data.files, ["docs/wiki/wiki/returns.md"]);

    const over = c.yes();

    assert.deepEqual(over.data.byHand.sort(), byHand);
    c.merge(over.data.branch);
    assert.equal(c.g("show", "refs/remotes/origin/main:docs/wiki/wiki/stock.md"), "# Stock");
    assert.doesNotMatch(c.g("show", "refs/remotes/origin/main:docs/wiki/wiki/.entries/0-index.md"), /prices/);
    assert.match(c.g("show", "refs/remotes/origin/main:docs/wiki/wiki/returns.md"), /Returns/);

    const last = c.run();

    assert.equal(last.data.upToDate, true);
    assert.deepEqual(last.data.byHand.sort(), byHand);
  }
});

test("the rules of a vault that is a repo count for its wikis, unless it ignores the wiki whole", (t) => {
  const c = project(t);

  git(c.notes, c.env, "init", "-q");
  c.put("private/salaries.md", "# Salaries\n");
  writeFileSync(join(c.notes, ".gitignore"), "private/\n");
  assert.ok(c.run({ place: "repo" }).data.leftOut.includes("private/salaries.md"));

  writeFileSync(join(c.notes, ".gitignore"), "/shop/\n");
  assert.ok(c.run({ place: "repo" }).data.files.includes("docs/wiki/wiki/stock.md"));
});

test("on another machine of the user's, with nothing the repo lacks, the wiki changes over", (t) => {
  const c = project(t);

  c.merge(c.yes({ place: "repo" }).data.branch);
  // What this machine kept of the move is the other's.
  rmSync(join(c.dir(), "../..", "wiki-moved.json"));
  assert.equal(c.run().data.stays, `${c.old} stays as it is`);

  // Unless they choose to keep it outside.
  c.yes({ place: "keep" });
  assert.equal(c.run().data.upToDate, true);
  assert.equal((vault(c.repo) as { project: string }).project, c.old);
  assert.equal(c.yes({ place: "repo" }).data.mayRemove, c.old);
});

test("a colleague's branch on origin chooses nothing for a user who kept their wiki outside, nor for one who has not chosen", (t) => {
  const c = project(t);
  const { branch } = c.yes({ place: "repo" }).data;

  c.g("update-ref", `refs/remotes/origin/${branch}`, branch);
  c.g("branch", "-q", "-D", branch);
  rmSync(join(c.dir(), "../..", "wiki-moved.json"));

  assert.match(c.run().error!, /ask the user where/);
  c.yes({ place: "keep" });
  assert.equal(c.run().data.upToDate, true);
});

test("what the wiki's own .gitignore keeps out of git stays out of the repo, and is named", (t) => {
  const c = project(t);

  c.put(".gitignore", "private/\n/wiki/index.md\n");
  c.put("private/salaries.md", "# Salaries\n");

  const preview = c.run({ place: "repo" });

  assert.ok(preview.data.leftOut.includes("private/salaries.md"));
  assert.ok(!preview.data.files.some((f: string) => f.includes("salaries")));
  assert.ok(preview.data.files.includes("docs/wiki/wiki/.entries/0-index.md"));

  const { branch } = c.yes({ place: "repo" }).data;

  assert.match(c.inBranch(branch, "wiki/.entries/0-index.md"), /how prices work/);
  c.merge(branch);
  assert.ok(c.yes().data.neverCopied.includes("private/salaries.md"));
});

test("a log with no index goes into the repo too", (t) => {
  const c = project(t);

  rmSync(join(c.old, "wiki/index.md"));
  assert.match(c.inBranch(c.yes({ place: "repo" }).data.branch, "wiki/.entries/0-log.md"), /\[\[prices\]\]/);
});

test("UTF-16 text is scanned, and what cannot be read is named", (t) => {
  const c = project(t);
  const secret = `token ghp_${"a1B2".repeat(9)}\n`;
  const little = Buffer.from(secret, "utf16le");

  for (const bytes of [
    little,
    Buffer.concat([Buffer.from([0xff, 0xfe]), little]),
    Buffer.from(little).swap16(),
    Buffer.from("\uFEFFlog\n", "utf16le").toString("latin1") + secret,
  ]) {
    writeFileSync(join(c.old, "raw/export.log"), bytes, "latin1");
    assert.match(c.run({ place: "repo" }).error!, /export\.log/);
  }

  rmSync(join(c.old, "raw/export.log"));
  assert.match(c.run({ place: "repo" }).data.warning, /cannot read what is not text: docs\/wiki\/raw\/img\/shelf\.png/);
});

test("a note with a byte in no encoding is scanned all the same", (t) => {
  const c = project(t);

  for (const odd of [Buffer.from([0xe9]), Buffer.from("\uFFFD"), Buffer.from([0])]) {
    writeFileSync(join(c.old, "wiki/stock.md"), Buffer.concat([odd, Buffer.from(` token ghp_${"a1B2".repeat(9)}\n`)]));
    assert.match(c.run({ place: "repo" }).error!, /stock\.md/);
  }
});

test("what the review of the later pages takes out is told and not proposed again; its branch waits until it is gone", (t) => {
  const c = project(t);

  c.merge(c.yes({ place: "repo" }).data.branch);
  c.put("raw/Features/3 - Returns.md", "# Returns\n");
  c.put("wiki/stock.md", "# Stock\n\nLater.\n");

  const { branch } = c.yes().data;

  c.g("switch", "-q", branch);
  c.g("rm", "-q", "docs/wiki/raw/Features/3 - Returns.md");
  c.g("commit", "-qam", "reviewed");
  c.g("switch", "-q", "main");

  const squashed = c.g("rev-parse", branch);

  // As the forge's own edit: the local branch still has the text the review took out.
  c.g("branch", "-q", "-f", branch, `${squashed}~1`);
  c.merge(squashed, true);
  assert.deepEqual(c.run().data.waits, [branch]);
  assert.equal(c.run().data.mayRemove, undefined);

  c.g("branch", "-q", "-D", branch);

  const last = c.run();

  assert.equal(last.data.upToDate, true);
  assert.deepEqual(last.data.onlyThere, ["raw/Features/3 - Returns.md"]);
  assert.equal(last.data.mayRemove, c.old);
});

test("a page taken out of the old wiki after the copy is said to be still in the repo; test data given as a map stays out", (t) => {
  const c = project(t);

  c.put("lathe.yaml", `repo: ${REPO_ID}\nenv:\n  test_data:\n    user: ana\n`);

  const { branch } = c.yes({ place: "repo" }).data;

  assert.doesNotMatch(c.inBranch(branch, "lathe.yaml"), /ana/);
  c.merge(branch);
  rmSync(join(c.old, "wiki/stock.md"));
  assert.deepEqual(c.run().data.stillInRepo, ["wiki/stock.md"]);
  assert.equal(c.run().data.files, undefined, "the page that links to it was not changed");
});

test("a secret found in the files together still stops the move when looking for its file fails", (t) => {
  const c = project(t);
  const bin = join(tempDir(t), "bin");

  // It finds something once, then breaks.
  mkdirSync(bin);
  writeFileSync(join(bin, "gitleaks"), `#!/bin/sh\ncat >/dev/null\n[ -e ${bin}/ran ] && exit 9\ntouch ${bin}/ran\nexit 3\n`, {
    mode: 0o755,
  });

  const path = process.env.PATH;

  process.env.PATH = `${bin}:${path}`;
  t.after(() => (process.env.PATH = path));
  assert.equal(scanFiles(new Map([["a.md", Buffer.from("a")]]), c.repo, c.home).findings.length, 1);
});

test("a finding stops the move and names its file; a repo others read needs a second yes, with every text shown", (t) => {
  const c = project(t);

  c.put("raw/Bugs/2 - A price.md", `token ghp_${"a1B2".repeat(9)}\n`);

  const before = state(c);
  const found = c.run({ place: "repo" });

  assert.equal(found.code, 3);
  assert.match(found.error!, /docs\/wiki\/raw\/Bugs\/2 - A price\.md/);
  assert.equal(found.data.hash, undefined);
  assert.equal(state(c), before);

  for (const readers of ["public", "unknown"] as const) {
    const p = project(t, readers);
    const first = p.run({ place: "repo" });

    assert.equal(first.data.hash, undefined, "nothing to approve before the user is told");
    assert.match(first.hint!, /--public/);

    const shown = p.run({ place: "repo", told: true });

    assert.equal(
      shown.data.texts.find((x: { file: string }) => x.file === "docs/wiki/raw/Features/1 - A shop.md").text,
      PAGES["raw/Features/1 - A shop.md"],
    );
    assert.ok(shown.data.review.ran);
    assert.match(shown.data.warning, /shelf\.png/);
    assert.equal(p.g("branch", "--list", "chore/*"), "");
    assert.equal(p.run({ place: "repo", told: true, approve: shown.data.hash }).code, 0);
  }
});

test("links to another project of the vault are named, and a link in the folder stops the copy", (t) => {
  const c = project(t);

  mkdirSync(join(c.notes, "other"));
  writeFileSync(join(c.notes, "other/taxes.md"), "# Taxes\n");
  c.put("wiki/stock.md", "See [[other/taxes]], [[prices]] and [[nowhere]].\n");
  assert.deepEqual(c.run({ place: "repo" }).data.brokenLinks, [{ file: "wiki/stock.md", link: "other/taxes" }]);

  symlinkSync(join(c.notes, "other/taxes.md"), join(c.old, "wiki/linked.md"));
  assert.match(c.run({ place: "repo" }).error!, /linked\.md is a link/);
});

test("no folder in use, inside the wiki or in the repo takes it, and a wiki already in the base is not mixed with it", (t) => {
  const c = project(t);
  const full = tempDir(t);

  writeFileSync(join(full, "x"), "x");

  for (const place of [full, join(c.old, "inner"), c.notes, join(c.repo, "notes"), "relative", join(full, "no/where")])
    assert.equal(c.run({ place }).code, 1, place);

  mkdirSync(join(c.repo, "docs/wiki"), { recursive: true });
  c.commit("docs/wiki/mine.md", "theirs\n");
  c.g("update-ref", "refs/remotes/origin/main", "HEAD");
  assert.match(c.run({ place: "repo" }).error!, /already has docs\/wiki/);
});

test("missing instructions are said, with how to add them, and those there are not", (t) => {
  const c = project(t);

  assert.match(c.run().data.instructions, /lth setup instructions/);
  writeFileSync(join(c.repo, "AGENTS.md"), "# shop\n");
  assert.equal(c.run().data.instructions, undefined);

  const own = project(t);

  writeFileSync(join(own.repo, "CLAUDE.md"), "# shop\n");
  assert.match(own.run().data.instructions, /to add it, move that text to an AGENTS\.md/);
});

test("a task open before goes on after it, its note on its own branch", (t) => {
  const c = project(t);

  c.start();
  c.criteria();
  c.move("6", "aligned", "building");

  assert.equal(c.run({ place: "repo" }).data.tasks[0].issue, "6");
  c.merge(c.yes({ place: "repo" }).data.branch);
  assert.equal(c.yes().code, 0);

  const note = call(() => branchNote(c.repo, c.home, { issue: "6" }));

  assert.equal(note.code, 0, note.error);
  assert.ok(note.data.note.startsWith(join(c.repo, "docs/wiki/raw/")));
});
