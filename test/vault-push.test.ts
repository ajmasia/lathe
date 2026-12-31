import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pushTask } from "../src/deliver-push.ts";
import { ask, call, cycle } from "./harness.ts";
import { git, tempDir } from "./helpers.ts";

type T = Parameters<typeof tempDir>[0];

const PAGE = "docs/wiki/wiki/forge.md";

interface Shown {
  file: string;
  change: string;
  text?: string;
  notText?: string;
  superseded?: boolean;
}

/** Task 6 built in a repo that keeps its wiki, read by whom `readers` says; `put` commits a file, or its removal. */
function kept(t: T, readers: "public" | "private" | "unknown" = "public") {
  const c = cycle(t);
  const g = (...args: string[]) => git(c.repo, c.env, ...args);

  c.config("vault.place", "repo");
  c.mem.hub.visibility = () => readers;
  c.built();

  const put = (file: string, text: string | Buffer | undefined) => {
    if (text === undefined) rmSync(join(c.repo, file));
    else {
      mkdirSync(dirname(join(c.repo, file)), { recursive: true });
      writeFileSync(join(c.repo, file), text);
    }

    g("add", "-A", file);
    g("commit", "-q", "-m", "docs(wiki): a page");
  };

  /** What the bare repo, the forge's, holds of the branch: nothing before its first push. */
  const pushed = () => git(c.bare, c.env, "for-each-ref", "--format=%(objectname)", `refs/heads/${c.state().branch}`);
  const wiki = (r: ReturnType<typeof c.push>) => r.data.wiki as Shown[];

  return { ...c, g, put, pushed, wiki };
}

test("the settings a branch would share are shown before its push too, with no place set", (t) => {
  const c = cycle(t);

  c.mem.hub.visibility = () => "public";
  c.built();
  mkdirSync(join(c.repo, "docs/wiki"), { recursive: true });
  writeFileSync(join(c.repo, "docs/wiki/lathe.yaml"), "language: es\n");
  git(c.repo, c.env, "add", "docs");
  git(c.repo, c.env, "commit", "-q", "-m", "chore: share the settings");

  const preview = c.push();

  assert.equal(preview.code, 3);
  assert.deepEqual(preview.data.wiki, [{ file: "docs/wiki/lathe.yaml", change: "new", text: "language: es\n" }]);
});

test("in a repo others may read, a push first shows each text of the wiki with the second review, and goes only with its hash", (t) => {
  for (const readers of ["public", "unknown"] as const) {
    const c = kept(t, readers);

    c.put(PAGE, "# Forge\n\nHow it works.\n");

    const seen: string[] = [];
    const preview = c.push(false, undefined, (system, input) => {
      seen.push(input);

      return ask(system, input);
    });

    assert.equal(preview.code, 3, readers);
    assert.deepEqual(c.wiki(preview), [{ file: PAGE, change: "new", text: "# Forge\n\nHow it works.\n" }]);
    assert.equal(preview.data.review.ran, true);
    assert.match(seen.join(), /How it works/, "the second review reads the text");
    assert.equal(c.pushed(), "");

    assert.equal(c.push(false, "0".repeat(64)).code, 3);
    assert.equal(c.pushed(), "");

    // Changed since: the old hash approves nothing.
    c.put(PAGE, "# Forge\n\nAnother text.\n");
    assert.equal(c.push(false, preview.data.hash).code, 3);
    assert.equal(c.pushed(), "");

    const ok = c.push(false, c.push().data.hash);

    assert.equal(ok.code, 0, ok.error);
    assert.equal(c.pushed(), c.head());
  }
});

test("a private repo, a push with no change in the wiki, and a repo that keeps none go as before", (t) => {
  const priv = kept(t, "private");

  priv.put(PAGE, "# Forge\n");
  assert.equal(priv.push().code, 0);

  const c = kept(t);

  assert.equal(c.push().code, 0, "no wiki file in it");
  c.put(PAGE, "# Forge\n");
  assert.equal(c.push(false, c.push().data.hash).code, 0);
  c.commit("b.txt", "code\n");
  assert.equal(c.push().code, 0, "the wiki's text went before");

  const none = kept(t);

  none.config("vault.place", "none");
  none.put("docs/wiki/notes.md", "The project's own page.\n");
  assert.equal(none.push().code, 0);
});

test("a text committed and then changed or taken out is shown too, as what the history would publish", (t) => {
  const c = kept(t);

  c.put(PAGE, "# Forge\n\nThe customer's name.\n");
  c.put(PAGE, "# Forge\n");
  c.put("docs/wiki/raw/Research/gone.md", "An unannounced plan.\n");
  c.put("docs/wiki/raw/Research/gone.md", undefined);

  const preview = c.push();
  const past = c.wiki(preview).filter((v) => v.superseded);

  assert.deepEqual(past.map((v) => v.text).sort(), ["# Forge\n\nThe customer's name.\n", "An unannounced plan.\n"]);
  assert.match(preview.error ?? "", /history/);
});

test("a text only a merge or a merged side branch holds is shown, and the base's own is not", (t) => {
  const c = kept(t);
  const branch = c.state().branch;

  // The base gained a page, which the forge has already.
  c.g("switch", "-q", "main");
  c.put("docs/wiki/wiki/base.md", "Published before.\n");
  c.g("push", "-q", "origin", "main");
  c.g("update-ref", "refs/remotes/origin/main", "main");

  c.g("switch", "-q", "-c", "side", branch);
  c.put(PAGE, "Only on the side.\n");
  c.put(PAGE, undefined);
  c.g("switch", "-q", branch);
  c.g("merge", "-q", "--no-ff", "--no-edit", "side");
  c.g("merge", "-q", "--no-ff", "--no-commit", "main");
  mkdirSync(join(c.repo, "docs/wiki/wiki"), { recursive: true });
  writeFileSync(join(c.repo, "docs/wiki/wiki/merge.md"), "Written in the merge.\n");
  c.g("add", "docs");
  c.g("commit", "-q", "--no-edit");

  const texts = c.wiki(c.push()).flatMap((v) => (v.text === undefined ? [] : [v.text]));

  assert.deepEqual(texts.sort(), ["Only on the side.\n", "Written in the merge.\n"]);
});

test("a rebase carrying the texts already approved asks nothing again", (t) => {
  const c = kept(t);

  c.put(PAGE, "# Forge\n");
  assert.equal(c.push(false, c.push().data.hash).code, 0);
  c.g("commit", "-q", "--amend", "-m", "docs(wiki): the same page, said better");

  const r = c.push(true);

  assert.equal(r.code, 0, r.error);
  assert.equal(c.pushed(), c.head());
});

test("what stops nobody from missing it: the approval policy, a second review that fails, no forge, and a place set to none", (t) => {
  const c = kept(t);

  c.put("docs/wiki/AGENTS.md", "# The project wiki\n");
  c.put(PAGE, "# Forge\n");
  c.config("approvals", "policy");

  const failed = c.push(false, undefined, () => {
    throw new Error("no answer");
  });

  assert.equal(failed.code, 3);
  assert.equal(failed.data.review.ran, false);
  assert.match(failed.data.warning, /second review did not run/);

  assert.equal(call(() => pushTask(c.repo, c.home, false)).code, 3, "no forge says who reads it");

  c.config("vault.place", "none");
  assert.equal(c.push().code, 3, "the branch carries lathe's wiki whatever the setting says now");
  assert.equal(c.pushed(), "");
});

test("a file that is not text, a link and a removal are named, never shown as text they are not", (t) => {
  const c = kept(t);

  c.put("docs/wiki/raw/picture.png", Buffer.from([0x89, 0x50, 0, 1, 2]));
  symlinkSync("/somewhere/else", join(c.repo, "docs/wiki/raw/link.md"));
  c.g("add", "docs");
  c.g("commit", "-q", "-m", "docs(wiki): a link");

  const wiki = c.wiki(c.push());

  assert.match(wiki.find((v) => v.file.endsWith(".png"))!.notText!, /git cat-file/);
  assert.equal(wiki.find((v) => v.file.endsWith("link.md"))!.text, "/somewhere/else");
});

test("the user's git settings do not hide a text from the preview", (t) => {
  const c = kept(t);

  for (const [key, value] of [
    ["log.showRoot", "false"],
    ["log.diffMerges", "off"],
    ["diff.relative", "true"],
    ["log.showSignature", "true"],
    ["diff.renames", "copies"],
    ["core.quotePath", "true"],
  ] as const)
    c.g("config", key, value);

  c.put("docs/wiki/raw/Research/Año.md", "Named with an ñ.\n");
  assert.deepEqual(
    c.wiki(c.push()).map((v) => v.file),
    ["docs/wiki/raw/Research/Año.md"],
  );
});

test("a scanner that fails says in the preview that the texts were not scanned, and that the push went ahead only when it did", (t) => {
  const c = kept(t);

  c.put(PAGE, "# Forge\n");
  // A gitleaks that fails leaves the outbound scan undone.
  mkdirSync(join(c.home, "bin"), { recursive: true });
  writeFileSync(join(c.home, "bin", "gitleaks"), "#!/bin/sh\nexit 7\n", { mode: 0o755 });
  process.env.PATH = `${join(c.home, "bin")}:${process.env.PATH}`;

  const preview = c.push(false, undefined, () => {
    throw new Error("no answer");
  });

  assert.equal(preview.code, 3);
  assert.equal(c.pushed(), "");
  assert.match(preview.data.warning, /scanner failed/);
  assert.doesNotMatch(preview.data.warning, /went ahead|nobody but the scanner/);

  const ok = c.push(false, preview.data.hash);

  assert.equal(ok.code, 0, ok.error);
  assert.match(ok.data.warning, /went ahead unchecked/);
});
