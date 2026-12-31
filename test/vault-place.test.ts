import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { setValue, updateUserConfig } from "../src/config.ts";
import { detect } from "../src/setup.ts";
import { lintVault } from "../src/vault-lint.ts";
import { branchNote, placeRefusal } from "../src/vault-repo.ts";
import { unmarked } from "../src/vault-index.ts";
import { vaultSetProblem, wikiIndex } from "../src/vault.ts";
import { addSource, initVault, wikiPage } from "../src/vault-wiki.ts";
import { resumeTask } from "../src/work.ts";
import { type Answer, call, cycle } from "./harness.ts";
import { git, lth, tempDir } from "./helpers.ts";

type T = Parameters<typeof tempDir>[0];

const NOTE = "6 - GitHub on the contract";

/** A repo whose wiki is in it, or in a folder outside it, with the vault's commands as functions. */
function placed(t: T, where: "repo" | "outside") {
  const c = cycle(t);
  const outside = join(tempDir(t), "repo");
  const project = where === "repo" ? join(c.repo, "docs", "wiki") : outside;
  const scratch = tempDir(t);

  c.config("vault.place", where === "repo" ? "repo" : outside);

  const g = (...args: string[]) => git(c.repo, c.env, ...args);

  const body = (text: string) => {
    const file = join(scratch, `${Math.random().toString(36).slice(2)}.md`);

    writeFileSync(file, text);

    return file;
  };

  const wiki = (page: string, file: string, summary: string, source: string, approve?: string) =>
    call(() => wikiPage(c.repo, c.home, page, { file, summary, source, approve }));

  /** A page previewed and written with its preview's hash. */
  const write = (page: string, text: string, source: string, summary = `What ${page} is`) => {
    const file = body(text);
    const preview = wiki(page, file, summary, source);

    assert.equal(preview.code, 3, preview.error);

    const written = wiki(page, file, summary, source, preview.data.hash);

    assert.equal(written.code, 0, written.error);

    return { preview, written };
  };

  const source = (name: string, text = "Read.\n") => call(() => addSource(c.repo, c.home, name, { file: body(text) }));
  const note = (retro?: string) => call(() => branchNote(c.repo, c.home, { retro: retro === undefined ? undefined : body(retro) }));
  const read = (path: string) => readFileSync(join(project, path), "utf8");

  const commitWiki = () => {
    g("add", "docs");
    g("commit", "-q", "-m", "docs(wiki): what it taught");
  };

  return { ...c, project, g, body, wiki, write, source, note, read, commitWiki };
}

/** Task 6 built, with its note and a page committed on its branch, then judged, reviewed and pushed. */
function delivered(t: T) {
  const c = placed(t, "repo");

  c.built();
  assert.equal(c.note("The plan held.\n").code, 0);
  c.write("forge", "# Forge\n\nHow it works.\n", NOTE);
  c.commitWiki();
  c.judge();
  c.review("code");
  c.review("security");
  assert.equal(c.push().code, 0);

  return c;
}

test("init, source, wiki, lint and the index answer the same with the wiki in the repo and outside it", (t) => {
  const answers = (["repo", "outside"] as const).map((where) => {
    const c = placed(t, where);

    c.start();

    /** An answer with its paths from the wiki's folder, and without what names one place: the hash and the entry. */
    const plain = (r: Answer) => {
      const data = JSON.parse(JSON.stringify(r.data).replaceAll(c.project, "<wiki>"));

      delete data.hash;
      delete data.entry;

      return { code: r.code, data };
    };

    const init = call(() => initVault(c.repo));
    const again = call(() => initVault(c.repo));
    const added = c.source("How forges page");
    const twice = c.source("How forges page");
    const first = c.write("forge", "# Forge\n\nSee [[tracker]].\n", "How forges page");
    const broken = call(() => lintVault(c.repo));
    const second = c.write("tracker", "# Tracker\n", "How forges page");
    const update = c.write("forge", "# Forge\n\nNew. See [[tracker]].\n", "How forges page", "Forges now");
    const clean = call(() => lintVault(c.repo));
    const index = wikiIndex(c.repo);

    assert.equal(call(() => resumeTask("6", c.repo)).data.wiki, index, "lth resume gives it");
    assert.equal(broken.code, 3);
    assert.equal(clean.code, 0, clean.error);

    return {
      answers: [init, again, added, first.preview, first.written, broken, second.written, update.preview, update.written, clean].map(plain),
      twice: twice.code,
      index: relative(c.project, index!),
      // In the repo the two that lathe rebuilds end saying so.
      files: ["AGENTS.md", "raw/Research/How forges page.md", "wiki/forge.md", "wiki/index.md", "wiki/log.md"].map((f) =>
        unmarked(c.read(f)),
      ),
    };
  });

  assert.deepEqual(answers[0], answers[1]);
  assert.match(answers[0]!.files[3]!, /^# repo wiki\n[\s\S]*\n- \[\[forge\]\] — Forges now\n- \[\[tracker\]\] — What tracker is\n$/);
});

test("none is no wiki even with a vault set, a place wins over the vault, and with no place the vault is used as before", (t) => {
  const c = placed(t, "outside");
  const vault = tempDir(t);

  mkdirSync(join(vault, "lathe", "wiki"), { recursive: true });
  writeFileSync(join(vault, "lathe", "wiki", "index.md"), "# lathe wiki\n");
  updateUserConfig((doc) => setValue(doc, "vault", vault));
  c.config("vault.project", "lathe");
  assert.equal(wikiIndex(c.repo), undefined, "the place given has no wiki yet");

  c.config("vault.place", "none");
  assert.equal(wikiIndex(c.repo), undefined);
  assert.ok(call(() => initVault(c.repo)).data.skipped);
  assert.ok(c.note().data.skipped);
  assert.equal(c.g("status", "--porcelain"), "", "nothing in the repo");

  const bare = cycle(t);

  updateUserConfig((doc) => setValue(doc, "vault", vault));
  bare.config("vault.project", "lathe");
  assert.equal(wikiIndex(bare.repo), join(vault, "lathe", "wiki", "index.md"));
});

test("a place lathe cannot use is refused: relative, below or above the key, or a folder inside the repo", (t) => {
  const c = cycle(t);
  const refused = (value: string) => placeRefusal(c.repo, value, false, () => c.mem.hub)?.code;

  for (const value of ["repo", "none", "/abs/wiki", "~/wiki"]) assert.equal(vaultSetProblem(false, "vault.place", value), undefined, value);

  for (const value of ["", "docs/wiki", "./x", "Repo"]) assert.ok(vaultSetProblem(false, "vault.place", value), value);

  assert.ok(vaultSetProblem(false, "vault.place.x", "repo"));
  assert.ok(vaultSetProblem(true, "vault.place", "repo"), "the place is the repo's");
  assert.equal(refused(join(tempDir(t), "wiki")), undefined);
  assert.equal(refused(join(c.repo, "notes")), 1);

  // Set by hand in the file, it is named where it is used.
  c.config("vault.place", join(c.repo, "notes"));
  assert.match(call(() => initVault(c.repo)).error ?? "", /inside the repo/);
});

test("a wiki goes into a repo others read only once the user is told and says yes again; a forge that cannot say counts as public", (t) => {
  const c = cycle(t);
  const place = (visibility: "public" | "private" | "unknown" | undefined, told = false, value = "repo") =>
    placeRefusal(c.repo, value, told, () => (visibility === undefined ? undefined : { visibility: () => visibility }));

  for (const visibility of ["public", "unknown", undefined] as const) {
    const r = place(visibility);

    assert.equal(r?.code, 3, String(visibility));
    assert.match(r?.error ?? "", /anyone will read/);
    assert.match(r?.hint ?? "", /ask again/);
    assert.equal(place(visibility, true), undefined, "told, and their yes");
  }

  assert.equal(place("private"), undefined);
  assert.equal(place("public", false, "none"), undefined);
});

test("lth config set vault.place asks again before a repo whose readers it cannot tell, and --public is for nothing else", (t) => {
  const c = cycle(t);
  const set = (...args: string[]) => lth(c.repo, c.env, "config", "set", ...args);

  // No forge is set here: lathe cannot tell who reads the repo.
  c.config("forge", "tool:none");
  assert.equal(set("vault.place", "repo").code, 3);
  assert.equal(lth(c.repo, c.env, "config", "get", "vault.place").code, 3, "not set");
  assert.equal(set("vault.project", "lathe", "--public").code, 1);
  assert.equal(set("vault.place", "none", "--public").code, 1);
  assert.equal(set("vault.place", "repo", "--public").code, 0);
  assert.equal(lth(c.repo, c.env, "config", "get", "vault.place").json.data.value, "repo");
  assert.equal(git(c.repo, c.env, "status", "--porcelain"), "", "choosing writes nothing in the repo");
});

test("lth setup detect leaves the wiki's place to the user, and proposes the repo for one that already carries its wiki", (t) => {
  const c = placed(t, "repo");
  const proposed = () => detect(c.repo).proposals.find((p) => p.key === "vault.place")!;

  assert.equal(proposed().value, null);
  c.g("switch", "-q", "-c", "docs/1-wiki");
  call(() => initVault(c.repo));
  c.commitWiki();
  assert.equal(proposed().value, "repo");
});

test("nothing is written in the repo's wiki on the base branch or a detached HEAD", (t) => {
  const c = placed(t, "repo");
  const page = c.body("# Forge\n");

  for (const at of [
    ["switch", "-q", "main"],
    ["checkout", "-q", "--detach"],
  ]) {
    c.g(...at);

    for (const r of [call(() => initVault(c.repo)), c.source("Paging"), c.wiki("forge", page, "x", "Paging")])
      assert.equal(r.code, 3, r.error);

    assert.equal(c.g("status", "--porcelain"), "");
  }
});

test("a task's note is a file of its branch, written again until its base holds it, its retro kept, and refused with a secret", (t) => {
  const c = placed(t, "repo");
  const path = `raw/Features/${NOTE}.md`;

  c.built();

  const first = c.note("The plan held.\n\n## Lessons\n\nTwo.\n");

  assert.equal(first.data.note, join(c.project, path));
  assert.equal(first.data.source, NOTE);
  assert.match(c.read(path), /## Evidence\n\nIt ships/);
  assert.match(c.read(path), /## Review\n\nNot run yet/);

  appendFileSync(join(c.dir(), "work.md"), "\n## Intent\n\nChanged since.\n");
  assert.equal(c.note().data.status, "updated");
  assert.match(c.read(path), /Changed since\./);
  assert.match(c.read(path), /## Retro\n\nThe plan held\.\n\n## Lessons\n\nTwo\.\n\n## Links/);

  const kept = c.read(path);

  assert.equal(c.note(`ghp_${"a1B2c3D4e5".repeat(4).slice(0, 36)}`).code, 1);
  assert.equal(c.read(path), kept);

  // Merged: it is a source from then on.
  c.commitWiki();
  c.g("branch", "-f", "main", "HEAD");
  assert.equal(c.note().code, 3);
  assert.equal(c.read(path), kept);
});

test("outside the repo there is no note of a branch: the close writes it", (t) => {
  const c = placed(t, "outside");

  c.built();
  assert.equal(c.note().code, 3);
  assert.ok(!existsSync(c.project));
});

test("a task moved to built without its note is told so only when the wiki is in the repo", (t) => {
  for (const where of ["repo", "outside"] as const) {
    const c = placed(t, where);

    c.start();
    c.criteria();
    c.commit("a.txt", "a\n");
    assert.equal(c.move("6", "aligned", "building", "built").data.wiki !== undefined, where === "repo");
  }
});

test("the pull request's preview lists the note and the pages, its OK covers them, and closing writes nothing more", (t) => {
  const c = delivered(t);
  const preview = c.pr();
  const wiki = preview.data.wiki as { file: string; change: string }[];

  assert.equal(preview.code, 3);

  for (const file of [`docs/wiki/raw/Features/${NOTE}.md`, "docs/wiki/wiki/forge.md"])
    assert.equal(wiki.find((f) => f.file === file)?.change, "new", file);

  assert.ok(!wiki.some((f) => /\/(index|log)\.md$/.test(f.file)), "what lathe rebuilds is not committed");
  assert.match(preview.error ?? "", /wiki's files/);
  assert.doesNotMatch(preview.data.warning ?? "", /does not carry the note/);

  const opened = c.pr({ approve: preview.data.hash });

  assert.equal(opened.code, 0, opened.error);
  assert.equal(c.pr().code, 0, "the same files are not asked twice");
  c.mem.pulls[0]!.state = "merged";

  const now = () => [c.g("status", "--porcelain", "--ignored"), c.head(), c.read("wiki/index.md"), c.read("wiki/log.md")];
  const before = now();

  assert.equal(c.close({ retro: c.body("Late.\n") }).code, 3, "a retro at close has no note to go in");

  const closed = c.close();

  assert.equal(closed.code, 0, closed.error);
  assert.deepEqual(closed.data.note, { note: "in the repo" });
  assert.deepEqual(now(), before);
});

test("a page changed after the pull request opened is shown before it goes back to review", (t) => {
  const c = delivered(t);

  c.pr({ approve: c.pr().data.hash });
  c.move("6", "building");
  c.write("forge", "# Forge\n\nCorrected.\n", NOTE);
  c.commitWiki();
  c.move("6", "built");
  c.review("code");
  c.review("security");
  c.judge();
  assert.equal(c.push().code, 0);

  const again = c.pr();

  assert.equal(again.code, 3, again.error);
  assert.ok(again.data.wiki.some((f: { file: string }) => f.file === "docs/wiki/wiki/forge.md"));
  assert.ok(!again.data.wiki.some((f: { file: string }) => f.file.includes("/raw/")), "what was approved is not asked again");
  assert.equal(c.pr({ approve: again.data.hash }).code, 0);
});

test("a pull request without the task's note says so when the wiki is in the repo", (t) => {
  const c = placed(t, "repo");

  c.ready();
  assert.match(c.pr().data.warning, /does not carry the note of task 6/);
});

test("two branches that each add a page merge with git alone, and the index and the log then hold both", (t) => {
  const c = placed(t, "repo");

  for (const page of ["forge", "tracker"]) {
    c.g("switch", "-q", "-c", `feat/${page}`, "main");
    assert.equal(c.source(`About ${page}`).code, 0);
    c.write(page, `# ${page}\n`, `About ${page}`);
    c.commitWiki();
  }

  c.g("switch", "-q", "main");
  c.g("merge", "-q", "--no-edit", "feat/forge");
  c.g("merge", "-q", "--no-edit", "feat/tracker");

  const index = readFileSync(wikiIndex(c.repo)!, "utf8");

  for (const page of ["forge", "tracker"]) {
    assert.match(index, new RegExp(`^- \\[\\[${page}\\]\\] — What ${page} is$`, "m"));
    assert.match(c.read("wiki/log.md"), new RegExp(`^- \\d{4}-\\d\\d-\\d\\d · \\[\\[${page}\\]\\]`, "m"));
  }

  assert.equal(call(() => lintVault(c.repo)).code, 0);
  assert.equal(c.g("status", "--porcelain"), "", "rebuilding them changes nothing git follows");
});

test("what lathe rebuilt on one branch is never taken for another's: branches of one checkout merge with git alone, each line once", (t) => {
  const c = placed(t, "repo");
  const pages = ["forge", "tracker", "judge"];

  for (const page of pages) {
    c.g("switch", "-q", "main");
    // The base has no wiki yet, whatever the branch before left on disk for git to ignore.
    assert.equal(wikiIndex(c.repo), undefined, `before ${page}`);
    assert.equal(call(() => lintVault(c.repo)).code, 0, `before ${page}`);
    c.g("switch", "-q", "-c", `feat/${page}`);
    c.source(`About ${page}`);
    c.write(page, `# ${page}\n`, `About ${page}`);
    c.commitWiki();
    assert.equal(call(() => lintVault(c.repo)).code, 0, `${page} lists no page it lacks`);
  }

  // Straight from one branch with a wiki to a new one of the base, with nothing read in between.
  c.g("switch", "-q", "-c", "feat/more", "main");
  c.source("About more");
  c.commitWiki();
  c.g("switch", "-q", "main");

  for (const branch of [...pages, "more"]) c.g("merge", "-q", "--no-edit", `feat/${branch}`);

  const lines = [readFileSync(wikiIndex(c.repo)!, "utf8"), c.read("wiki/log.md")].map((text) =>
    text.split("\n").filter((l) => /^- /.test(l)),
  );

  assert.deepEqual(
    lines.map((l) => l.length),
    [3, 3],
  );
});

test("a wiki copied into the repo keeps the index and the log it had, for the next clone too", (t) => {
  const c = placed(t, "repo");
  const index = "# My wiki\n\n## Areas\n\n- [[forge]] — Old line\n- [[other]] — Other\n";

  c.g("switch", "-q", "-c", "docs/1-wiki");

  for (const [path, text] of [
    ["wiki/index.md", index],
    ["wiki/log.md", "# Log\n\n- 2026-01-02 · [[forge]] · [[Old]] (new)\n"],
    ["raw/Research/Old.md", "Old\n"],
  ] as const) {
    mkdirSync(dirname(join(c.project, path)), { recursive: true });
    writeFileSync(join(c.project, path), text);
  }

  assert.equal(readFileSync(wikiIndex(c.repo)!, "utf8"), index, "read as it is before anything is written");
  c.write("forge", "# Forge\n", "Old", "New line");
  c.commitWiki();
  rmSync(join(c.project, "wiki", "index.md"));
  rmSync(join(c.project, "wiki", "log.md"));

  assert.equal(unmarked(readFileSync(wikiIndex(c.repo)!, "utf8")), index.replace("Old line", "New line"));
  assert.match(c.read("wiki/log.md"), /2026-01-02 · \[\[forge\]\] · \[\[Old\]\] \(new\)\n- \d{4}/);
});

test("a wiki copied out of a repo and back keeps its index and its log, whatever was written outside or is left on the branch", (t) => {
  for (const [written, entries, whole] of [
    [false, false, true],
    [false, true, true],
    [true, false, true],
    [true, true, true],
    // Without its entries, one written outside still says by itself that it came from there.
    [true, false, false],
    [true, true, false],
  ] as const) {
    const c = placed(t, "repo");
    const outside = join(tempDir(t), "repo");
    const what = `written outside: ${written}, entries on the branch: ${entries}, entries copied: ${whole}`;

    c.g("switch", "-q", "-c", "docs/1-wiki");
    c.source("Paging");
    c.write("forge", "# Forge\n", "Paging", "Old line");

    if (entries) c.commitWiki();

    // A page the branch it comes back to may lack.
    c.write("tracker", "# Tracker\n", "Paging");
    wikiIndex(c.repo);
    cpSync(c.project, outside, { recursive: true, filter: (from) => whole || !from.endsWith(".entries") });

    if (written) {
      c.config("vault.place", outside);
      c.write("forge", "# Forge\n\nOutside.\n", "Paging", "New line");
      c.config("vault.place", "repo");
    }

    const want = ["index.md", "log.md"].map((f) => unmarked(readFileSync(join(outside, "wiki", f), "utf8")));
    const has = () => ["wiki/index.md", "wiki/log.md"].map((f) => unmarked(c.read(f)));

    if (entries) c.g("clean", "-fdq", "docs");
    else rmSync(c.project, { recursive: true });

    cpSync(outside, c.project, { recursive: true });

    assert.ok(wikiIndex(c.repo), what);
    assert.deepEqual(has(), want, `a read loses nothing; ${what}`);
    assert.equal(call(() => initVault(c.repo)).code, 0);
    c.commitWiki();

    // As a clone has it: only what git carries.
    c.g("clean", "-fdxq", "docs");
    wikiIndex(c.repo);
    assert.deepEqual(has(), want, `a clone has both; ${what}`);
    assert.equal(call(() => lintVault(c.repo)).code, 0, what);

    c.write("judge", "# Judge\n", "Paging");
    assert.match(c.read("wiki/index.md"), /\[\[judge\]\]/);
    assert.equal(c.read("wiki/log.md").match(/^- /gm)!.length, written ? 4 : 3, `each write logged once; ${what}`);
  }
});

test("an entry removed by hand keeps its text out, though its page stays and the index that had it is still on disk", (t) => {
  for (const others of [true, false]) {
    const c = placed(t, "repo");
    const folder = join(c.project, "wiki", ".entries");

    c.g("switch", "-q", "-c", "docs/1-wiki");
    c.source("Paging");

    if (others) c.write("tracker", "# Tracker\n", "Paging");

    c.write("forge", "# Forge\n", "Paging", "Made for a customer");
    rmSync(
      join(
        folder,
        readdirSync(folder).find((f) => f.includes("-forge-"))!,
      ),
    );

    const held = () =>
      [...readdirSync(folder).map((f) => join(folder, f)), ...["index.md", "log.md"].map((f) => join(c.project, "wiki", f))]
        .filter((f) => existsSync(f))
        .map((f) => readFileSync(f, "utf8"))
        .join("\n");

    wikiIndex(c.repo);
    assert.doesNotMatch(held(), /customer/, "after a read");
    c.write("forge", "# Forge\n\nAgain.\n", "Paging", "How it works");
    assert.doesNotMatch(held(), /customer/, "after the next write");
    assert.match(c.read("wiki/index.md"), /\[\[forge\]\] — How it works/);
    assert.equal(c.read("wiki/log.md").match(/\[\[forge\]\]/g)!.length, 1, "the removed write is not in the log either");
  }
});

test("an index lathe rebuilt is rebuilt again after an edit by hand, wherever the edit is, and never kept as copied in", (t) => {
  const c = placed(t, "repo");
  const index = join(c.project, "wiki", "index.md");

  c.g("switch", "-q", "-c", "docs/1-wiki");
  c.source("Paging");
  c.write("forge", "# Forge\n", "Paging");

  const rebuilt = readFileSync(index, "utf8");

  for (const edited of [`${rebuilt}- [[x]] — by hand\n`, rebuilt.trimEnd(), rebuilt.replaceAll("\n", "\r\n"), `by hand\n${rebuilt}`]) {
    writeFileSync(index, edited);
    c.source(`Another ${Math.random()}`);
    assert.equal(readFileSync(wikiIndex(c.repo)!, "utf8"), rebuilt);
    assert.ok(!readdirSync(join(c.project, "wiki", ".entries")).some((f) => f.startsWith("0-")));
  }

  // Out of the repo the comment goes with the first write there, edited or not.
  const outside = join(tempDir(t), "repo");

  cpSync(c.project, outside, { recursive: true });
  writeFileSync(join(outside, "wiki", "index.md"), `${rebuilt}- [[x]] — by hand\n`);
  c.config("vault.place", outside);
  c.write("tracker", "# Tracker\n", "Paging");
  assert.doesNotMatch(readFileSync(join(outside, "wiki", "index.md"), "utf8"), /<!--/);
});

test("two branches that each took an entry out keep the entries of the pages merged before, and merge with git alone", (t) => {
  const c = placed(t, "repo");
  const folder = join(c.project, "wiki", ".entries");
  const entry = (page: string) => readdirSync(folder).filter((f) => f.includes(`-${page}-`));

  c.g("switch", "-q", "-c", "docs/1-wiki");
  c.source("Paging");

  for (const page of ["base", "forge", "tracker"]) c.write(page, `# ${page}\n`, "Paging");

  c.commitWiki();
  c.g("switch", "-q", "main");
  c.g("merge", "-q", "docs/1-wiki");

  for (const page of ["forge", "tracker"]) {
    c.g("switch", "-q", "-c", `feat/${page}`, "main");
    wikiIndex(c.repo);
    rmSync(join(folder, entry(page)[0]!));
    c.write(page, `# ${page}\n\nAgain.\n`, "Paging", `${page} said again`);
    assert.deepEqual([entry("base").length, readdirSync(folder).filter((f) => f.startsWith("0-"))], [1, []], page);
    c.commitWiki();
  }

  c.g("switch", "-q", "main");
  c.g("merge", "-q", "--no-edit", "feat/forge");
  c.g("merge", "-q", "--no-edit", "feat/tracker");
  assert.match(readFileSync(wikiIndex(c.repo)!, "utf8"), /base is\n[\s\S]*said again\n[\s\S]*said again\n/);
  assert.equal(call(() => lintVault(c.repo)).code, 0);
});

test("a page that changed since its preview is not overwritten, and lathe says so", (t) => {
  for (const where of ["outside", "repo"] as const) {
    const c = placed(t, where);

    c.g("switch", "-q", "-c", "feat/1-x");
    c.source("Paging");
    c.write("forge", "# Forge\n", "Paging");

    const file = c.body("# Forge\n\nMine.\n");
    const { hash } = c.wiki("forge", file, "Mine", "Paging").data;
    const theirs = "# Forge\n\nTheirs, from another machine.\n\nSources: [[Paging]]\n";
    const log = c.read("wiki/log.md");

    writeFileSync(join(c.project, "wiki", "forge.md"), theirs);

    const r = c.wiki("forge", file, "Mine", "Paging", hash);

    assert.equal(r.code, 3);
    assert.equal(r.data.changed, true);
    assert.match(r.error ?? "", /changed since lathe read it/);
    assert.equal(c.read("wiki/forge.md"), theirs);
    assert.equal(c.read("wiki/log.md"), log);

    // One that appeared since its preview has changed too.
    const fresh = c.wiki("new", file, "New", "Paging").data.hash;

    writeFileSync(join(c.project, "wiki", "new.md"), "Theirs.\n");
    assert.equal(c.wiki("new", file, "New", "Paging", fresh).data.changed, true);
    rmSync(join(c.project, "wiki", "new.md"));
    assert.equal(c.wiki("new", file, "New", "Paging", fresh).code, 0);
  }
});

test("a branch's links never take lathe out of the wiki's folder, to read or to write", (t) => {
  const c = placed(t, "repo");
  const elsewhere = join(tempDir(t), "elsewhere.md");
  const text = "- [[stolen]] — a private line\n";
  const wiki = join(c.project, "wiki");

  c.g("switch", "-q", "-c", "feat/1-x");
  c.source("Paging");
  c.write("forge", "# Forge\n", "Paging");
  writeFileSync(elsewhere, text);

  symlinkSync(elsewhere, join(wiki, ".entries", "2020-stolen.md"));
  symlinkSync(elsewhere, join(wiki, ".entries", "0-index.md"));
  assert.doesNotMatch(readFileSync(wikiIndex(c.repo)!, "utf8"), /private/);

  rmSync(join(wiki, "index.md"));
  symlinkSync(elsewhere, join(wiki, "index.md"));
  assert.equal(wikiIndex(c.repo), undefined);
  assert.equal(call(() => lintVault(c.repo)).code, 1);
  assert.equal(c.wiki("forge", c.body("# F\n"), "x", "Paging").code, 1);
  assert.equal(readFileSync(elsewhere, "utf8"), text);

  rmSync(c.project, { recursive: true });
  symlinkSync(tempDir(t), c.project);
  assert.equal(wikiIndex(c.repo), undefined);
  assert.match(call(() => initVault(c.repo)).error ?? "", /is a link/);
});

test("in a task's session the wiki is written only when it is in the repo", (t) => {
  const c = cycle(t);
  const worktree = join(tempDir(t), "wt");
  const body = join(c.home, "body.md");

  c.config("vault.place", "repo");
  c.start();
  git(c.repo, c.env, "switch", "-q", "main");
  git(c.repo, c.env, "worktree", "add", "-q", worktree, c.state().branch);
  writeFileSync(join(c.dir(), "state.json"), JSON.stringify({ ...c.state(), worktree }));
  writeFileSync(body, "Read.\n");

  const args = ["vault", "wiki", "forge", "--body-file", body, "--summary", "x", "--source", "Paging"];

  assert.equal(lth(worktree, c.env, "vault", "source", "Paging", "--body-file", body).code, 0);
  assert.equal(lth(worktree, c.env, "vault", "note", "6").code, 0);
  assert.equal(lth(worktree, c.env, ...args, "--approve", lth(worktree, c.env, ...args).json.data.hash).code, 0);

  c.config("vault.place", join(tempDir(t), "wiki"));
  assert.equal(lth(worktree, c.env, "vault", "source", "Other", "--body-file", body).code, 3);
});
