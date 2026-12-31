import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getValue, readRepoConfig, setValue, updateRepoConfig, updateUserConfig } from "../src/config.ts";
import { sensitiveOf } from "../src/risk.ts";
import { sharedReport, setting } from "../src/shared.ts";
import { scanFiles } from "../src/publish.ts";
import { upgrade } from "../src/upgrade.ts";
import type { UpgradeOptions } from "../src/upgrade-settings.ts";
import { vault } from "../src/vault.ts";
import { lintVault } from "../src/vault-lint.ts";
import { branchNote } from "../src/vault-repo.ts";
import { type Answer, call, cycle, REPO_ID } from "./harness.ts";
import { git, tempDir } from "./helpers.ts";

type T = Parameters<typeof tempDir>[0];

const PAGES: Record<string, string> = {
  "AGENTS.md": "# The project wiki\n\nMine.\n",
  "raw/Features/1 - A shop.md": "# A shop\n",
  "raw/Bugs/2 - A price.md": "# A price\n\nSee [[1 - A shop]].\n",
  "wiki/prices.md": "# Prices\n\nHow. See [[shop/wiki/stock|the stock]] and [[stock]].\n\nSources: [[2 - A price]]\n",
  "wiki/stock.md": "# Stock\n\nSources: [[shop/raw/Features/1 - A shop]]\n",
  "wiki/index.md": "# shop wiki\n\n- [[prices]] — how prices work\n- [[stock]] — how stock works\n",
  "wiki/log.md": "# Log\n\n- 2026-01-02 · [[prices]] · [[2 - A price]] (new)\n",
  "raw/img/shelf.png": "\u0000png",
  ".obsidian/app.json": "{}\n",
};

/** A project as lathe 0.3 set it up: its settings the user's, its wiki in a vault of theirs, named by its project. */
function project(t: T, readers: "private" | "public" | "unknown" = "private") {
  const c = cycle(t);
  const notes = join(tempDir(t), "notes");
  const old = join(notes, "shop");

  const put = (path: string, text: string) => {
    mkdirSync(dirname(join(old, path)), { recursive: true });
    writeFileSync(join(old, path), text);
  };

  for (const [path, text] of Object.entries(PAGES)) put(path, text);

  updateUserConfig((doc) => setValue(doc, "vault", notes));

  const mine = (name: string, value: string) => updateRepoConfig(REPO_ID, (doc) => setValue(doc, name, value));
  const own = (name: string) => getValue(readRepoConfig(REPO_ID), name);

  mine("vault.project", "shop");
  mine("commands.lint", "npm run lint");
  mine("language", "es");
  mine("approvals", "all");
  mine("env.test_data", "ana, in the safe");

  const g = (...args: string[]) => git(c.repo, c.env, ...args);

  const run = (opts: UpgradeOptions = {}): Answer =>
    call(() =>
      upgrade(c.repo, opts, {
        home: c.home,
        forge: () => ({ name: "github", visibility: () => readers }),
        ask: () => '{"findings":[]}',
      }),
    );

  /** The step after its preview. */
  const yes = (opts: UpgradeOptions = {}): Answer => {
    const preview = run(opts);

    assert.equal(preview.code, 3, JSON.stringify(preview));
    assert.ok(preview.data.hash, JSON.stringify(preview));

    return run({ ...opts, approve: preview.data.hash });
  };

  /** The pull request merged and fetched, with a merge commit or squashed. */
  const merge = (branch: string, squash = false) => {
    const at = g("symbolic-ref", "--short", "HEAD");

    g("switch", "-q", "-C", "merging", "refs/remotes/origin/main");
    g("merge", "-q", ...(squash ? ["--squash"] : ["--no-ff", "-m", "merge"]), branch);

    if (squash) g("commit", "-q", "-m", "squashed");

    g("update-ref", "refs/remotes/origin/main", "HEAD");
    g("switch", "-q", at);
    g("branch", "-q", "-D", "merging");
  };

  const inBranch = (branch: string, path: string) => g("show", `${branch}:docs/wiki/${path}`);

  return { ...c, notes, old, put, mine, own, g, run, yes, merge, inBranch };
}

/** Everything a run could change, but lathe's own log: settings, both wikis, branches and the checkout. */
function state(c: ReturnType<typeof project>): string {
  const files = (dir: string): string[] =>
    readdirSync(dir, { recursive: true, encoding: "utf8" })
      .filter((f) => !f.startsWith(".git") && !f.endsWith("events.jsonl") && statSync(join(dir, f)).isFile())
      .sort()
      .map((f) => `${f}\0${readFileSync(join(dir, f), "utf8")}`);

  return JSON.stringify([files(c.home), files(c.notes), files(c.repo), c.g("for-each-ref"), c.g("status", "--porcelain")]);
}

const namesOf = (list: Record<string, string>[]) => list.map((s) => s["key"]!);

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

test("settings already beside the wiki go with it into the repo", (t) => {
  const c = project(t);

  c.yes({ place: "keep" });
  assert.match(c.inBranch(c.yes({ place: "repo" }).data.branch, "lathe.yaml"), /language: es/);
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

test("--leave and test data count for settings already beside the wiki too, and what the new file lacks stays the user's", (t) => {
  const c = project(t);

  c.yes({ place: "keep", share: ["env.test_data"] });
  assert.match(c.run({ place: "keep", leave: ["language"] }).error!, /shares language already/);
  assert.equal(c.own("env.test_data"), undefined);

  const { branch } = c.yes({ place: "repo", leave: ["language"] }).data;

  assert.doesNotMatch(c.inBranch(branch, "lathe.yaml"), /in the safe|language/);
  assert.match(c.inBranch(branch, "lathe.yaml"), /npm run lint/);
  c.merge(branch);
  assert.deepEqual(c.yes().data.becomeYours.sort(), ["env.test_data", "language"]);
  assert.equal(setting(c.repo, "language"), "es");
  assert.equal(setting(c.repo, "env.test_data"), "ana, in the safe");
});

test("with nothing shared the place chosen is remembered, and the folder in use is never one to remove", (t) => {
  const c = project(t);
  const to = join(tempDir(t), "bookshop");
  const leave = [...namesOf(c.run().data.settings), "env.test_data"];

  assert.equal(c.yes({ place: to, leave }).code, 0);
  assert.equal(existsSync(join(to, "lathe.yaml")), false);
  assert.equal(c.run().data.upToDate, true);
  assert.equal(c.run().data.mayRemove, c.old);

  c.mine("vault.place", c.old);
  assert.equal(c.yes({ place: "keep", leave }).code, 0);
  assert.equal(c.run().data.upToDate, true);
  assert.equal(c.run().data.mayRemove, undefined);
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

test("a setting left out is remembered with a lathe.yaml there before, outside the repo and in it, until it is asked for", (t) => {
  const c = project(t);

  c.put("lathe.yaml", `repo: ${REPO_ID}\nlanguage: es\n`);
  updateRepoConfig(REPO_ID, (doc) => void doc.deleteIn(["language"]));

  const leave = namesOf(c.run().data.settings).filter((k) => k !== "language");

  assert.ok(leave.includes("commands.lint"));
  assert.equal(c.run({ place: "keep", leave }).data.upToDate, true);
  assert.equal(c.run().data.upToDate, true);

  c.merge(c.yes({ place: "repo", leave }).data.branch);
  c.yes();
  assert.equal(c.run().data.upToDate, true);

  const { branch } = c.yes({ share: ["commands.lint"] }).data;

  assert.match(c.inBranch(branch, "lathe.yaml"), /language: es\n(.*\n)*.*lint: npm run lint/);
});

test("one the old file shared is left out for good too, in a new folder and when the repo's branch is started again", (t) => {
  const c = project(t);

  c.yes({ place: "keep" });

  const { branch } = c.yes({ place: "repo", leave: ["language"] }).data;

  c.g("branch", "-q", "-D", branch);
  assert.doesNotMatch(c.inBranch(c.yes({ place: "repo" }).data.branch, "lathe.yaml"), /language/);

  const f = project(t);
  const to = join(tempDir(t), "bookshop");

  f.yes({ place: "keep" });
  f.yes({ place: to, leave: ["language"] });
  assert.equal(f.own("language"), "es");
  assert.equal(f.run().data.upToDate, true);
});

test("a setting that cannot be beside the team's is said, never written over it", (t) => {
  const c = project(t);

  c.put("lathe.yaml", `repo: ${REPO_ID}\nforge: github\n`);
  updateRepoConfig(REPO_ID, (doc) => void doc.deleteIn(["forge"]));
  c.mine("forge.required_checks", "build");

  const { branch } = c.yes({ place: "repo" }).data;

  assert.match(c.inBranch(branch, "lathe.yaml"), /forge: github/);
  c.merge(branch);
  c.yes();
  assert.match(c.run({ share: ["forge.required_checks"] }).error!, /holds only one of the two/);
  // One that every clone would refuse.
  c.mine("git.branch", "{type} {slug}");
  assert.match(c.run({ share: ["git.branch"] }).error!, /would refuse it/);
});

test("the sensitive paths only the old file had stay sensitive when they are left out", (t) => {
  const c = project(t);

  c.put("lathe.yaml", `repo: ${REPO_ID}\nrisk:\n  tier2: src/auth/**, src/{a,b}/**\n`);
  c.mine("risk.tier2", "src/pay/**");
  c.yes({ place: join(tempDir(t), "bookshop"), leave: ["risk.tier2"] });
  assert.deepEqual(sensitiveOf(c.repo).sort(), ["src/auth/**", "src/pay/**", "src/{a,b}/**"]);
});

test("a setting to share waits, and says so, while a branch of lathe's does", (t) => {
  const c = project(t);

  c.merge(c.yes({ place: "repo", leave: ["language", "commands.lint"] }).data.branch);
  c.yes();
  rmSync(c.old, { recursive: true });

  const { branch } = c.yes({ share: ["language"] }).data;

  assert.deepEqual(c.run({ share: ["commands.lint"] }).data.waits, [branch]);
  assert.equal(c.run({ share: ["commands.lint"] }).code, 3);
  assert.deepEqual(c.run().data.waits, [branch]);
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

  for (const bytes of [little, Buffer.concat([Buffer.from([0xff, 0xfe]), little]), Buffer.from(little).swap16()]) {
    writeFileSync(join(c.old, "raw/export.log"), bytes);
    assert.match(c.run({ place: "repo" }).error!, /export\.log/);
  }

  rmSync(join(c.old, "raw/export.log"));
  assert.match(c.run({ place: "repo" }).data.warning, /cannot read what is not text: docs\/wiki\/raw\/img\/shelf\.png/);
});

test("a setting left out is shared once the user asks for it", (t) => {
  const c = project(t);

  c.yes({ place: "keep", leave: ["language"] });
  assert.equal(c.run().data.upToDate, true);
  c.yes({ place: "keep", share: ["env.test_data", "language"] });
  assert.match(readFileSync(join(c.old, "lathe.yaml"), "utf8"), /in the safe/);
  assert.match(readFileSync(join(c.old, "lathe.yaml"), "utf8"), /language: es/);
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

test("the user's settings the file beside the wiki lacks are offered, and one changed there after the copy is not lost", (t) => {
  const c = project(t);

  c.put("lathe.yaml", `repo: ${REPO_ID}\nlanguage: es\n`);
  assert.ok(namesOf(c.run().data.settings).includes("commands.lint"));

  const { branch } = c.yes({ place: "repo", leave: ["commands.lint"] }).data;

  updateRepoConfig(REPO_ID, (doc) => void doc.deleteIn(["language"]));
  c.put("lathe.yaml", `repo: ${REPO_ID}\nlanguage: fr\n`);
  c.merge(branch);
  assert.deepEqual(c.yes().data.becomeYours, ["language"]);
  assert.equal(setting(c.repo, "language"), "fr");
  assert.ok(c.run().data.yoursOnly.includes("commands.lint"));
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

test("a base that says where the shared file is read from stays the user's", (t) => {
  const c = project(t);

  c.g("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  c.g("update-ref", "refs/remotes/origin/develop", "refs/remotes/origin/main");
  c.mine("git.base", "develop");
  c.yes({ place: "keep" });
  assert.equal(c.own("git.base"), "develop");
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
