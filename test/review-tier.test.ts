import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { notes } from "../src/doctor.ts";
import { reviewPlan } from "../src/review.ts";
import { reportTask } from "../src/sessions.ts";
import { startTask } from "../src/work.ts";
import { call, cycle } from "./harness.ts";
import { git } from "./helpers.ts";

type T = Parameters<typeof cycle>[0];

/** lathe's own sensitive paths (#137): its code and skills keep the security lens. */
const LATHE_TIER2 =
  "src/**, skills/**, bin/**, hooks/**, scripts/**, AGENTS.md, CLAUDE.md, .github/**, package.json, package-lock.json, *.config.*, tsconfig.json";

/** Task 6 built with one commit of `file`, under lathe's `risk.tier2`, judged; `cwd` is where it was built. */
function builtWith(t: T, file: string, worktree = false) {
  const c = cycle(t);

  c.config("risk.tier2", LATHE_TIER2);
  assert.equal(call(() => startTask(c.mem.hub, "6", c.repo, undefined, worktree)).code, 0);

  const cwd: string = worktree ? c.state().worktree : c.repo;

  c.criteria();
  mkdirSync(dirname(join(cwd, file)), { recursive: true });
  writeFileSync(join(cwd, file), "hello world\n");
  git(cwd, c.env, "add", file);
  git(cwd, c.env, "commit", "-q", "-m", `feat(forge): ${file}`);
  c.move("6", "aligned", "building", "built");
  writeFileSync(
    join(c.dir(), "work.md"),
    "# 6\n\n## Criteria\n\n- [x] It works.\n\n## Evidence\n\nnode --test passed.\n\n## Summary\n\nIt ships.\n\n## Pull request\n\nfeat(forge): ship it\n\n## Problem\nCloses #6\n",
  );
  assert.equal(c.judge({}, "6", cwd).code, 0, "the judge runs on every tier");

  const plan = () => call(() => reviewPlan(c.mem.hub, "6", cwd, c.mem.hub));
  const review = (lens: "code" | "security", findings: unknown[] = []) =>
    assert.equal(c.review(lens, findings, {}, {}, "6", cwd).code, findings.length > 0 ? 3 : 0);

  return { ...c, cwd, plan, review, reviewRound: (lens: "code" | "security") => c.review(lens, [], {}, {}, "6", cwd) };
}

test("lth review without a lens answers the tier, why and the lenses it asks for, running none", (t) => {
  for (const [file, tier, lenses] of [
    ["docs/guide.md", 0, []],
    ["test/a.test.ts", 1, ["code"]],
    ["src/a.ts", 2, ["code", "security"]],
    ["skills/build/SKILL.md", 2, ["code", "security"]],
    // lathe's agent instructions and CI configuration get the security lens too (S1-1).
    ["AGENTS.md", 2, ["code", "security"]],
    ["CLAUDE.md", 2, ["code", "security"]],
    [".github/workflows/ci.yml", 2, ["code", "security"]],
    // Everything that runs is tier 2 (S4-2): only tests alone stay tier 1.
    ["scripts/changelog.ts", 2, ["code", "security"]],
    ["package.json", 2, ["code", "security"]],
    ["package-lock.json", 2, ["code", "security"]],
    ["eslint.config.js", 2, ["code", "security"]],
    ["tsconfig.json", 2, ["code", "security"]],
  ] as const) {
    const c = builtWith(t, file);
    const r = c.plan();

    assert.equal(r.code, 0, JSON.stringify(r));
    assert.equal(r.data.tier, tier, file);
    assert.deepEqual(r.data.lenses, lenses, file);
    assert.ok(r.data.why, "and why");
    assert.match(r.data.next, lenses.length > 0 ? /lth review 6 --lens code/ : /no lens to run: lth judge 6/, file);
    assert.equal(c.inputs().filter((i: { kind?: string }) => i.kind === "review").length, 0, "no reviewer ran");
  }
});

test("a skill change under lathe's risk.tier2 is tier 2, while one to a test alone is tier 1", (t) => {
  assert.equal(builtWith(t, "skills/deliver/SKILL.md").plan().data.why, "sensitive paths (risk.tier2): skills/deliver/SKILL.md");
  assert.equal(builtWith(t, "test/a.test.ts").plan().data.why, "code changes");
});

test("the plan says where each lens it asks for stands on HEAD", (t) => {
  const c = builtWith(t, "src/a.ts");

  c.review("code");
  assert.deepEqual(c.plan().data.reviews, [
    { lens: "code", review: "passed" },
    { lens: "security", review: "not run" },
  ]);
  assert.match(c.plan().data.next, /lth review 6 --lens security/);

  // Criteria changed since a review: the gate refuses it, so the plan asks for it again (C1-2).
  c.review("security");

  const issue = c.mem.store.get("6")!;

  issue.body = issue.body.replace("It says so.", "It says so, loudly.");
  assert.deepEqual(
    c.plan().data.reviews.map((r: { review: string }) => r.review),
    ["stale", "stale"],
  );
  assert.match(c.plan().data.next, /lth review 6 --lens code, lth review 6 --lens security/);
});

test("a docs-only change opens its pull request with no lens", (t) => {
  const c = builtWith(t, "docs/guide.md");

  c.push();

  const preview = c.pr();

  assert.equal(preview.code, 3);
  assert.ok(preview.data?.hash, JSON.stringify(preview));
  assert.match(preview.data.body, /\*\*Tier 0\*\*: documentation only/);
});

test("the gate takes the tier from the files the forge has, not a local ref the agent can move (S2-1)", (t) => {
  const c = builtWith(t, "src/a.ts");

  c.commit("more.md", "more\n", "docs(forge): more");
  c.judge();

  // The code commit made the base here: against it only the docs commit is left.
  const main = git(c.repo, c.env, "rev-parse", "refs/remotes/origin/main");

  git(c.repo, c.env, "update-ref", "refs/remotes/origin/main", "HEAD~1");
  assert.equal(c.plan().data.tier, 0, "the local ref says documentation only");
  c.push();

  const refused = c.pr();

  assert.match(refused.error ?? "", /no code review/, JSON.stringify(refused));

  // The lenses read the change on the real base (S7-1 refuses them otherwise).
  git(c.repo, c.env, "update-ref", "refs/remotes/origin/main", main);
  c.review("code");
  c.review("security");

  const preview = c.pr();

  assert.ok(preview.data?.hash, JSON.stringify(preview));
  assert.match(preview.data.body, /\*\*Tier 2\*\*: sensitive paths \(risk\.tier2\): src\/a\.ts/, "the Risk section says so too");
});

test("a ref planted under the forge's base commit's name does not pick the files either (S4-1)", (t) => {
  const c = builtWith(t, "src/a.ts");

  c.commit("more.md", "more\n", "docs(forge): more");
  c.judge();
  git(c.repo, c.env, "update-ref", `refs/remotes/origin/${git(c.repo, c.env, "rev-parse", "main")}`, "HEAD~1");
  c.push();
  assert.match(c.pr().error ?? "", /no code review/);
});

test("a replace ref standing in for the forge's base commit does not pick the files either (S5-1)", (t) => {
  const c = builtWith(t, "src/a.ts");

  c.commit("more.md", "more\n", "docs(forge): more");
  c.judge();
  git(c.repo, c.env, "replace", git(c.repo, c.env, "rev-parse", "main"), "HEAD~1");
  c.push();
  assert.match(c.pr().error ?? "", /no code review/);
});

test("a graft that makes the forge's base descend from the code commit does not pick the files either (S6-1)", (t) => {
  const c = builtWith(t, "src/a.ts");

  c.commit("more.md", "more\n", "docs(forge): more");
  c.judge();

  c.push();

  // Planted once pushed: the gate is what must not be fooled.
  const code = git(c.repo, c.env, "rev-parse", "HEAD~1");
  const grafts = join(c.repo, ".git", "info", "grafts");

  mkdirSync(dirname(grafts), { recursive: true });
  writeFileSync(grafts, `${git(c.repo, c.env, "rev-parse", "main")} ${code}\n`);
  assert.match(c.pr().error ?? "", /no code review/);
});

test("the lenses read the diff from the forge's base commit, whatever this checkout's base says (S7-1)", (t) => {
  const c = builtWith(t, "src/a.ts");

  c.commit("more.md", "more\n", "docs(forge): more");
  c.judge();

  // The base moved here onto the code commit; the forge still names its own.
  const main = git(c.repo, c.env, "rev-parse", "refs/remotes/origin/main");

  c.mem.bases.main = { baseSha: main, behindBy: 0 };
  git(c.repo, c.env, "update-ref", "refs/remotes/origin/main", "HEAD~1");
  c.review("code");

  const sealed = c.sealed("review-code.json");
  const shown = c
    .inputs()
    .filter((i: { kind?: string }) => i.kind === "review")
    .at(-1).diff as string;

  assert.deepEqual(sealed.base, { commit: main, point: main, from: "the forge" });
  assert.deepEqual(sealed.files, ["more.md", "src/a.ts"]);
  assert.match(shown, /src\/a\.ts/, "the reviewer is shown the code");

  c.review("security");
  c.push();
  assert.ok(c.pr().data?.hash, "the gate lets it through");
});

test("with no forge answer a lens reads this checkout's base, sealed as an estimate, which the gate does not take", (t) => {
  const c = builtWith(t, "src/a.ts");
  const forgeBase = c.mem.forgeBase.of;

  c.mem.forgeBase.of = undefined;
  c.commit("more.md", "more\n", "docs(forge): more");
  c.judge();

  const main = git(c.repo, c.env, "rev-parse", "refs/remotes/origin/main");

  git(c.repo, c.env, "update-ref", "refs/remotes/origin/main", "HEAD~1");
  c.review("code");
  assert.match(c.sealed("review-code.json").base.from, /the forge could not say its base, so this diff is an estimate/);
  c.review("security");
  c.push();
  assert.match(c.pr().error ?? "", /did not say where this pull request starts/);

  // The forge answers again: the lenses read from where the pull request starts, and the gate lets it through.
  c.mem.forgeBase.of = forgeBase;
  assert.match(c.pr().error ?? "", /the code review read this checkout's base, an estimate/);
  git(c.repo, c.env, "update-ref", "refs/remotes/origin/main", main);
  c.review("code");
  c.review("security");
  assert.ok(c.pr().data?.hash);
});

test("a lens that read from another commit than where the pull request starts does not pass, even shown every file (S8-1)", (t) => {
  const c = builtWith(t, "src/a.ts");

  c.mem.forgeBase.of = undefined;

  const main = git(c.repo, c.env, "rev-parse", "refs/remotes/origin/main");

  // The payload, then a commit touching the same file and a doc: from the payload, a lens sees only the touch.
  c.commit("src/a.ts", "hello world \n", "style(forge): touch");
  c.commit("more.md", "more\n", "docs(forge): more");
  c.judge();
  git(c.repo, c.env, "update-ref", "refs/remotes/origin/main", "HEAD~2");
  c.review("code");
  c.review("security");
  assert.ok(c.sealed("review-code.json").files.includes("src/a.ts"), "every file shown");
  c.push();

  // Once pushed, the forge names where the pull request starts.
  c.mem.bases.main = { baseSha: main, behindBy: 0 };
  assert.match(c.pr().error ?? "", /the code review read this checkout's base, an estimate/);

  c.review("code");
  c.review("security");
  assert.ok(c.pr().data?.hash, "read again from the forge's base");
});

test("a forge that lists no file cannot say: every lens is needed (S8-2)", (t) => {
  const c = builtWith(t, "test/a.test.ts");

  c.mem.forgeFiles.of = () => [];
  c.review("code");
  c.push();
  assert.match(c.pr().error ?? "", /no security review/);
});

test("adopting an open pull request shows and hashes a risk.tier2 changed during the task (C8-1)", (t) => {
  const c = builtWith(t, "src/a.ts");

  c.review("code");
  c.review("security");
  c.push();
  c.mem.pulls.push({
    number: "55",
    url: "u",
    state: "open",
    head: c.state().branch,
    base: "main",
    headSha: git(c.repo, c.env, "rev-parse", "HEAD"),
    title: "t",
    body: "b",
    draft: false,
    assignee: "",
  });
  c.config("risk.tier2", "");

  const preview = c.pr();

  assert.equal(preview.code, 3, JSON.stringify(preview));
  assert.deepEqual(preview.data.tier2Changed, { atStart: LATHE_TIER2.split(", "), now: [] });
  assert.match(preview.data.warning, /risk\.tier2 changed during this task/);
  assert.equal(c.pr({ approve: preview.data.hash }).code, 0, "adopted with the user's OK");
});

test("a lens read from this checkout's base passes only as an estimate (C8-2)", (t) => {
  const c = builtWith(t, "src/a.ts");

  c.mem.forgeBase.of = undefined;
  c.review("code");
  assert.equal(c.plan().data.reviews[0].review, "passed on an estimated base");
  assert.match(c.plan().data.next, /code read an estimated base: once pushed, run it again if lth pr create asks for it/);
});

test("without the forge's file list, both lenses are required, and the preview says so", (t) => {
  const c = builtWith(t, "test/a.test.ts");

  c.mem.forgeFiles.of = undefined;
  c.review("code");
  c.push();
  assert.match(c.pr().error ?? "", /no security review/);

  c.review("security");

  const preview = c.pr();

  assert.ok(preview.data?.hash, JSON.stringify(preview));
  assert.match(preview.data.warning, /did not give the files this pull request changes; the lenses of every tier were needed/);
});

test("with neither the forge's file list nor its base commit, nothing opens, even with both lenses (S12-2)", (t) => {
  const c = builtWith(t, "test/a.test.ts");

  c.mem.forgeBase.of = undefined;
  c.mem.forgeFiles.of = undefined;
  c.review("code");
  c.review("security");
  c.push();

  const refused = c.pr();

  assert.equal(refused.data, undefined, "no preview");
  assert.match(refused.error ?? "", /did not say where this pull request starts .* nor the files it changes/);
  assert.match(
    refused.hint ?? "",
    /run it again if the forge's API failed for a moment .*; a tool adapter needs pr\.compare and pr\.files/,
  );
  assert.equal(c.mem.pulls.length, 0, "nothing opened");
});

test("with the forge's file list but no base commit, nothing opens, even with both lenses: it fails closed (S9-1)", (t) => {
  const c = builtWith(t, "test/a.test.ts");

  c.mem.forgeBase.of = undefined;
  c.review("code");
  c.review("security");
  c.push();

  const refused = c.pr();

  assert.equal(refused.code, 3);
  assert.equal(refused.data, undefined, "no preview");
  assert.match(refused.error ?? "", /did not say where this pull request starts/);
  assert.match(refused.hint ?? "", /run it again if the forge's API failed for a moment .*; a tool adapter needs pr\.compare$/);
  assert.equal(c.mem.pulls.length, 0, "nothing opened");
});

test("a gate the tier relaxes counts no lens sealed on an estimated base", (t) => {
  const c = builtWith(t, "test/a.test.ts");
  const forgeBase = c.mem.forgeBase.of;

  // Read before the forge could say: an estimate, from the very same commit.
  c.mem.forgeBase.of = undefined;
  c.review("code");
  c.push();
  c.mem.forgeBase.of = forgeBase;
  assert.match(
    c.pr().error ?? "",
    /the code review read this checkout's base, an estimate, and the gate takes only one read from the forge's/,
  );

  c.review("code");
  assert.ok(c.pr().data?.hash, "read from the forge's base, it counts");
});

test("a risk warning approved for an open pull request asks nothing again on the next commit (C9-1)", (t) => {
  const c = builtWith(t, "src/a.ts");
  const adopt = () =>
    c.mem.pulls.push({
      number: "55",
      url: "u",
      state: "open",
      head: c.state().branch,
      base: "main",
      headSha: git(c.repo, c.env, "rev-parse", "HEAD"),
      title: "t",
      body: "b",
      draft: false,
      assignee: "",
    });

  c.review("code");
  c.review("security");
  c.push();
  adopt();
  c.config("risk.tier2", "");

  const first = c.pr();

  assert.equal(c.pr({ approve: first.data.hash }).code, 0);

  // A CI fix: a new commit, built, reviewed, judged and pushed; the same warning stands.
  c.move("6", "building");
  c.commit("src/b.ts", "b\n", "fix(forge): b");
  c.move("6", "built");
  c.judge();
  c.review("code");
  c.review("security");
  c.push();

  const again = c.pr();

  assert.equal(again.code, 0, JSON.stringify(again));
  assert.equal(again.data.created, false);
});

test("risk.tier2 is frozen when the task starts: cleared mid-task, it still asks for the security lens, and the preview says so", (t) => {
  const c = builtWith(t, "src/a.ts");

  assert.deepEqual(c.state().tier2, LATHE_TIER2.split(", "), "kept in the task's state");

  c.config("risk.tier2", "");
  assert.deepEqual(c.plan().data.lenses, ["code", "security"], "the estimate holds it too");
  c.review("code");
  c.push();
  assert.match(c.pr().error ?? "", /no security review/);

  c.review("security");

  const preview = c.pr();

  assert.ok(preview.data?.hash, JSON.stringify(preview));
  assert.deepEqual(preview.data.tier2Changed, { atStart: LATHE_TIER2.split(", "), now: [] });
  assert.match(preview.data.warning, /risk\.tier2 changed during this task/);
  assert.match(preview.data.body, /\*\*Tier 2\*\*/);

  // Set back as it was, nothing is said.
  c.config("risk.tier2", LATHE_TIER2);
  assert.equal(c.pr().data.tier2Changed, undefined);
});

test("tier 1 needs the code lens and not the security one", (t) => {
  const c = builtWith(t, "test/a.test.ts");

  c.push();
  assert.match(c.pr().error!, /no code review/);

  c.review("code");

  const preview = c.pr();

  assert.ok(preview.data?.hash, JSON.stringify(preview));
});

test("tier 2 needs both lenses on the same commit", (t) => {
  const c = builtWith(t, "src/a.ts");

  c.review("code");
  c.push();
  assert.match(c.pr().error!, /no security review/);

  c.review("security");
  assert.ok(c.pr().data?.hash);
});

test("a lens the tier does not ask for still brings its decisions to the preview", (t) => {
  const c = builtWith(t, "test/a.test.ts");
  const decision = {
    title: "greet whom?",
    severity: "blocker",
    kind: "decision",
    quote: { path: "test/a.test.ts", line: 1, text: "hello world" },
    confirm: "read it",
    scenario: "the user may want another greeting",
  };

  c.review("code");
  c.review("security", [decision]);
  c.push();

  const preview = c.pr();

  assert.ok(preview.data?.hash, JSON.stringify(preview));
  assert.match(JSON.stringify(preview.data), /greet whom\?/);

  // A later commit leaves that review behind, yet the code lens counts its decision as raised: the
  // preview still shows it, or no one would answer it (C2-1).
  c.commit("test/b.test.ts", "more\n", "test(forge): b");
  c.review("code");
  c.judge();
  c.push();

  const after = c.pr();

  assert.match(JSON.stringify(after.data), /greet whom\?/, JSON.stringify(after));
});

test("an open finding of a lens the tier does not ask for is shown in the preview, and blocks nothing", (t) => {
  const c = builtWith(t, "test/a.test.ts");
  const defect = {
    title: "the greeting leaks a path",
    severity: "blocker",
    kind: "technical",
    quote: { path: "test/a.test.ts", line: 1, text: "hello world" },
    confirm: "read it",
    scenario: "a reader sees the path",
  };

  c.review("code");
  c.review("security", [defect]);
  c.push();

  const preview = c.pr();

  assert.ok(preview.data?.hash, JSON.stringify(preview));
  assert.deepEqual(
    preview.data.decisions.map((d: { id: string; title: string; open?: string }) => [d.id, d.title, Boolean(d.open)]),
    [["S1-1", "the greeting leaks a path", true]],
  );
  assert.match(preview.data.decisions[0].open, /^still open/);

  // On a later commit the lens has not seen, the finding is said to come from an older one (C6-2).
  c.commit("test/b.test.ts", "more\n", "test(forge): b");
  c.review("code");
  c.judge();
  c.push();

  const later = c.pr().data.decisions[0];

  assert.equal(later.id, "S1-1", "still shown");
  assert.match(later.open, /found on [0-9a-f]{7}, an older commit/);
});

test("when the forge does not say its base, lth review and lth work report name both lenses, as the gate will (C10-1)", (t) => {
  const c = builtWith(t, "test/a.test.ts", true);

  assert.deepEqual(c.plan().data.lenses, ["code"], "the forge names its base: the tier's");

  c.mem.forgeBase.of = undefined;

  const plan = c.plan().data;

  assert.deepEqual(plan.lenses, ["code", "security"]);
  assert.match(plan.why, /the forge did not say its base, so the pull request's gate asks for the lenses of every tier/);

  c.review("code");
  assert.match(call(() => reportTask(c.cwd, undefined, c.mem.hub)).hint ?? "", /lth review 6 --lens security/);
});

test("a lens is shown every line, whatever .gitattributes or a diff driver says (S12-1)", (t) => {
  const c = builtWith(t, "src/a.ts");

  c.commit(".gitattributes", "* -diff\n", "chore(forge): attributes");
  git(c.repo, c.env, "config", "diff.external", "true");
  c.judge();
  c.review("code");

  const shown = c
    .inputs()
    .filter((i: { kind?: string }) => i.kind === "review")
    .at(-1).diff as string;

  assert.match(shown, /\+hello world/, "the payload's lines");
  assert.doesNotMatch(shown, /Binary files/);
});

test("a lens is shown a submodule bump, whatever diff.ignoreSubmodules says (S14-1)", (t) => {
  const c = builtWith(t, "src/a.ts");
  const sha = git(c.repo, c.env, "rev-parse", "HEAD");

  git(c.repo, c.env, "update-index", "--add", "--cacheinfo", `160000,${sha},vendor/dep`);
  git(c.repo, c.env, "commit", "-q", "-m", "chore(forge): bump dep");
  git(c.repo, c.env, "config", "diff.ignoreSubmodules", "all");
  c.judge();
  c.review("code");

  const shown = c
    .inputs()
    .filter((i: { kind?: string }) => i.kind === "review")
    .at(-1).diff as string;

  assert.match(shown, new RegExp(`\\+Subproject commit ${sha}`));
});

test("the lenses take the base the gate takes: a base merged elsewhere is not followed unless it is a task's branch (C13-1)", (t) => {
  const c = builtWith(t, "src/a.ts");

  // main itself was merged into a release branch once, as in a dev to main flow.
  c.mem.pulls.push({
    number: "9",
    url: "u",
    state: "merged",
    head: "main",
    base: "release",
    headSha: git(c.repo, c.env, "rev-parse", "main"),
    title: "release",
    body: "b",
    draft: false,
    assignee: "",
  });
  c.review("code");
  assert.deepEqual(c.sealed("review-code.json").base.commit, git(c.repo, c.env, "rev-parse", "main"));
  assert.equal(c.sealed("review-code.json").base.from, "the forge");
});

test("with the forge's base commit not fetched, a lens says to fetch it, and reads no estimate (C14-1)", (t) => {
  const c = builtWith(t, "src/a.ts");

  c.mem.bases.main = { baseSha: "f".repeat(40), behindBy: 1 };

  const r = c.reviewRound("code");

  assert.equal(r.code, 3);
  assert.match(r.error ?? "", /the forge's main is at fffffff, which is not here/);
  assert.match(r.hint ?? "", /^fetch main, then run it again/);
  assert.equal(existsSync(join(c.dir(), "review-code.json")), false, "nothing sealed");
  assert.match(c.plan().data.next, /fetch main first: the forge's base is not here/);
});

test("with the forge's base commit not fetched, an open pull request's gate says to fetch, nothing more (C11-1)", (t) => {
  const c = builtWith(t, "src/a.ts");

  c.review("code");
  c.review("security");
  c.push();
  assert.equal(c.pr({ approve: c.pr().data.hash }).code, 0);
  assert.equal(c.state().state, "in_review");

  c.mem.bases.main = { baseSha: "f".repeat(40), behindBy: 1 };

  const r = c.pr();

  assert.match(r.error ?? "", /is not here/);
  assert.match(r.hint ?? "", /^fetch main, then run it again/);
  assert.doesNotMatch(r.hint ?? "", /work move/);
});

test("lth work report asks for exactly the lenses of the change's tier", (t) => {
  const tier1 = builtWith(t, "test/a.test.ts", true);
  const report = (c: ReturnType<typeof builtWith>) => call(() => reportTask(c.cwd, undefined, c.mem.hub));

  assert.match(report(tier1).hint!, /lth review 6 --lens code/);
  tier1.review("code");

  const reported = report(tier1);

  assert.equal(reported.code, 0, JSON.stringify(reported));
  assert.deepEqual(
    tier1.sealed("report.json").review.map((r: { lens: string }) => r.lens),
    ["code"],
  );

  const docs = builtWith(t, "docs/guide.md", true);

  assert.equal(report(docs).code, 0, "documentation only: no lens");

  const tier2 = builtWith(t, "skills/build/SKILL.md", true);

  tier2.review("code");
  assert.match(report(tier2).hint!, /lth review 6 --lens security/);
});

test("lth doctor warns when the repo sets no risk.tier2", (t) => {
  const c = cycle(t);

  // What lth doctor gives among its notes, not the helper alone: a note warns without failing doctor.
  const risk = () => notes(c.repo).find((n) => n.name === "risk tiers");

  c.config("risk.tier2", "");
  assert.equal(risk()?.ok, false);
  assert.match(risk()?.detail ?? "", /no risk\.tier2 set.*security lens/);

  c.config("risk.tier2", LATHE_TIER2);
  assert.equal(risk()?.ok, true);
});
