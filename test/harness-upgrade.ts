/** What the tests of `lth setup upgrade` share: a project as lathe 0.3 set it up. */
import assert from "node:assert/strict";
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getValue, readRepoConfig, setValue, updateRepoConfig, updateUserConfig } from "../src/config.ts";
import { upgrade } from "../src/upgrade.ts";
import type { UpgradeOptions } from "../src/upgrade-settings.ts";
import { type Answer, call, cycle, REPO_ID } from "./harness.ts";
import { git, tempDir } from "./helpers.ts";

type T = Parameters<typeof tempDir>[0];

export const PAGES: Record<string, string> = {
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
export function project(t: T, readers: "private" | "public" | "unknown" = "private") {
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
export function state(c: ReturnType<typeof project>): string {
  const files = (dir: string): string[] =>
    readdirSync(dir, { recursive: true, encoding: "utf8" })
      .filter((f) => !f.startsWith(".git") && !f.endsWith("events.jsonl") && statSync(join(dir, f)).isFile())
      .sort()
      .map((f) => `${f}\0${readFileSync(join(dir, f), "utf8")}`);

  return JSON.stringify([files(c.home), files(c.notes), files(c.repo), c.g("for-each-ref"), c.g("status", "--porcelain")]);
}

export const namesOf = (list: Record<string, string>[]) => list.map((s) => s["key"]!);
