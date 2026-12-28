import { after, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { checkIssue, checkPullRequest, checkRelations, checkRuns, type Forge, type Tracker } from "../src/contract.ts";
import { LthError, NotSupported } from "../src/output.ts";
import { clickupTracker } from "../src/trackers/clickup.ts";
import { githubTracker } from "../src/trackers/github.ts";
import { toolTracker } from "../src/trackers/tool.ts";
import { isolatedEnv, tempDir } from "./helpers.ts";
import { clickupEnv, clickupState, fakeClickUp, ghState, standIns, withStandIns } from "./trackers.ts";

const clickup = await fakeClickUp();

after(() => clickup.stop());

type T = Parameters<typeof tempDir>[0];

interface Subject {
  tracker: Tracker & Forge;
  issue: string;
  /** Another issue of the same repo, to block and parent the first. */
  other: string;
  comments: number;
  /** Where the last posted comment can be read back, for writable adapters. */
  posted?: () => string | undefined;
  /** An issue the adapter created, read back by its id. */
  created?: (id: string) => { title: string; body: string; labels: string[] } | undefined;
}

/** What an adapter does not offer: the forge half (a tracker only), and milestones (ClickUp has none). */
interface Limits {
  forge?: false;
  milestones?: false;
  /** ClickUp cannot make a subtask a task again. */
  unparent?: false;
}

const notYet = (e: unknown) => e instanceof NotSupported;

/** A gh state with a second issue, #8, to block and parent #6. */
function withSecond<S extends ReturnType<typeof ghState>>(state: S): S {
  return {
    ...state,
    issues: {
      ...state.issues,
      "owner/repo#8": { number: 8, title: "Another", state: "open", user: "jroe", body: "", labels: ["type/feature"], comments: [] },
    },
  };
}

/** The contract every tracker adapter must keep, built-in or external (ADR 0005). */
function conformance(name: string, make: (t: T) => Subject, writable: boolean, limits: Limits = {}) {
  test(`${name}: says who it acts as and whether it can write`, (t) => {
    const { tracker } = make(t);

    assert.equal(typeof tracker.name, "string");
    assert.equal(tracker.readOnly, !writable);
    assert.ok(tracker.viewer().length > 0);
  });

  test(`${name}: ${limits.forge === false ? "is not a forge, and says so" : "answers the forge contract too"}`, (t) => {
    const forge: Forge = make(t).tracker;

    if (limits.forge === false) assert.throws(() => forge.pullRequest("feat/x"), /not a forge/);
    else assert.ok(forge.viewer().length > 0);
  });

  test(`${name}: fetches an issue with every comment and its labels, in the contract's shape`, (t) => {
    const { tracker, issue, comments } = make(t);
    const got = checkIssue(tracker.fetchIssue(issue));

    assert.equal(got.id, issue);
    assert.equal(got.comments.length, comments);
    assert.ok(got.labels.length > 0);
  });

  test(`${name}: a missing issue is an answer to act on, not a crash`, (t) => {
    const { tracker } = make(t);

    assert.throws(
      () => tracker.fetchIssue("424242"),
      (e: unknown) => e instanceof LthError && e.code === 3,
    );
  });

  test(`${name}: answers pull requests, checks and required checks in the contract's shape`, { skip: limits.forge === false }, (t) => {
    const { tracker } = make(t);
    const pr = tracker.pullRequest("feat/x");

    if (pr) checkPullRequest(pr);

    assert.ok(Array.isArray(checkRuns(tracker.checks("a".repeat(40)))));

    const required = tracker.requiredChecks("main");

    assert.ok(required === undefined || required.every((c) => typeof c === "string"));

    const base = tracker.compare("main", "a".repeat(40));

    assert.ok(base === undefined || (typeof base.baseSha === "string" && Number.isInteger(base.behindBy)));

    const files = tracker.changedFiles("main", "a".repeat(40));

    assert.ok(files === undefined || files.every((f) => typeof f === "string"));
  });

  test(
    `${name}: ${writable ? "retargets a pull request" : "refuses to retarget a pull request"}`,
    // GitHub's own test retargets a pull request its stand-in holds; the tool stand-ins answer any number.
    { skip: limits.forge === false || name === "github" },
    (t) => {
      const { tracker } = make(t);

      if (writable) assert.doesNotThrow(() => tracker.retarget("12", "main"));
      else assert.throws(() => tracker.retarget("12", "main"), LthError);
    },
  );

  test(
    `${name}: ${writable ? "edits a pull request's title and description" : "refuses to edit a pull request"}`,
    // GitHub's own test edits a pull request its stand-in holds, as with a retarget.
    { skip: limits.forge === false || name === "github" },
    (t) => {
      const { tracker } = make(t);
      const edit = () => tracker.editPullRequest("12", { title: "feat(x): y", body: "b" });

      if (writable) assert.doesNotThrow(edit);
      else assert.throws(edit, LthError);
    },
  );

  test(
    `${name}: ${writable ? "asks reviewers and makes a draft ready" : "refuses to ask reviewers or make a draft ready"}`,
    // GitHub's own test does both on a pull request its stand-in holds, as with a retarget.
    { skip: limits.forge === false || name === "github" },
    (t) => {
      const { tracker } = make(t);

      assert.deepEqual(tracker.recentReviews(), [{ number: "3", files: ["src/a.ts"], reviewers: ["second"] }]);

      if (writable) {
        assert.deepEqual(tracker.requestReviewers("12", ["second"]), ["second"]);
        assert.doesNotThrow(() => tracker.markReady("12"));
      } else {
        assert.throws(() => tracker.requestReviewers("12", ["second"]), LthError);
        assert.throws(() => tracker.markReady("12"), LthError);
      }
    },
  );

  test(`${name}: ${writable ? "closes an issue" : "refuses to close an issue"}`, (t) => {
    const { tracker, issue } = make(t);

    if (writable) assert.ok(["closed", "already"].includes(tracker.closeIssue(issue)));
    else assert.throws(() => tracker.closeIssue(issue), LthError);
  });

  test(`${name}: says who can read what it publishes, in the contract's words`, (t) => {
    assert.ok(["public", "private", "unknown"].includes(make(t).tracker.visibility()));
  });

  test(`${name}: ${writable ? "moves an issue to a status" : "refuses to move an issue"}`, (t) => {
    const { tracker, issue } = make(t);

    if (writable) tracker.setStatus(issue, "in-progress");
    else assert.throws(() => tracker.setStatus(issue, "in-progress"), LthError);
  });

  test(`${name}: lists the repo's labels`, (t) => {
    const labels = make(t).tracker.labels();

    assert.ok(labels.length > 0);
    assert.ok(labels.every((l) => typeof l === "string" && l !== ""));
  });

  test(`${name}: ${writable ? "creates a label" : "refuses to create a label"}`, (t) => {
    const { tracker } = make(t);

    if (writable) assert.doesNotThrow(() => tracker.createLabel("type/docs"));
    else assert.throws(() => tracker.createLabel("type/docs"), LthError);
  });

  test(`${name}: ${writable ? "creates an issue exactly as given" : "refuses to create an issue"}`, (t) => {
    const { tracker, created } = make(t);
    const issue = { title: "A follow-up", body: "exact body\n\nwith `code` ", labels: [tracker.labels()[0]!] };

    if (writable) {
      const { id, url } = tracker.createIssue(issue);

      assert.ok(id !== "");
      assert.match(url, /^https:\/\//);

      if (created) assert.deepEqual(created(id), issue);
    } else {
      assert.throws(() => tracker.createIssue(issue), LthError);
    }
  });

  test(`${name}: lists issues one line each, in the contract's shape`, (t) => {
    const { tracker, issue } = make(t);
    const lines = tracker.listIssues({ state: "all", labels: [] });

    assert.ok(lines.some((l) => l.id === issue));
    assert.ok(lines.every((l) => typeof l.title === "string" && ["open", "closed"].includes(l.state) && Array.isArray(l.labels)));
  });

  test(`${name}: ${writable ? "edits and labels an issue" : "refuses to edit or label an issue"}`, (t) => {
    const { tracker, issue, created } = make(t);

    if (writable) {
      const label = tracker.labels().at(-1)!;

      assert.match(tracker.editIssue(issue, { title: "New title", body: "new body" }).url, /^https:\/\//);
      assert.ok(tracker.changeLabels(issue, { add: [label], remove: [] }).includes(label));
      assert.ok(!tracker.changeLabels(issue, { add: [], remove: [label] }).includes(label));

      if (created) assert.deepEqual({ ...created(issue), labels: undefined }, { title: "New title", body: "new body", labels: undefined });
    } else {
      assert.throws(() => tracker.editIssue(issue, { title: "New title" }), LthError);
      assert.throws(() => tracker.changeLabels(issue, { add: ["bug"], remove: [] }), LthError);
    }
  });

  test(`${name}: ${limits.milestones === false ? "says it has no milestones" : writable ? "sets and clears the milestone of an issue" : "refuses to set a milestone"}`, (t) => {
    const { tracker, issue } = make(t);

    if (limits.milestones === false) {
      assert.throws(() => tracker.milestones(), notYet);

      return assert.throws(() => tracker.setMilestone(issue, "v1"), notYet);
    }

    const milestone = tracker.milestones()[0]!;

    if (writable) {
      tracker.setMilestone(issue, milestone);
      tracker.setMilestone(issue, null);
    } else {
      assert.throws(() => tracker.setMilestone(issue, milestone), LthError);
    }
  });

  test(`${name}: ${writable ? "records and takes away a blocker and a parent" : "refuses to record a blocker or a parent"}`, (t) => {
    const { tracker, issue, other } = make(t);

    assert.deepEqual(checkRelations(tracker.relations(issue)), { blockers: [], parent: null, children: [] });

    if (!writable) {
      assert.throws(() => tracker.block(issue, other, false), LthError);

      return assert.throws(() => tracker.setParent(issue, other), LthError);
    }

    assert.equal(tracker.block(issue, other, false), "recorded");
    // Already so: nothing changes, and it says so the same way.
    assert.equal(tracker.block(issue, other, false), "recorded");
    tracker.setParent(issue, other);

    const got = checkRelations(tracker.relations(issue));

    assert.deepEqual(
      got.blockers.map((b) => b.id),
      [other],
    );
    assert.ok(["open", "closed"].includes(got.blockers[0]!.state));
    assert.equal(got.parent, other);
    assert.deepEqual(tracker.relations(other).children, [issue]);

    tracker.block(issue, other, true);
    assert.deepEqual(tracker.relations(issue).blockers, []);

    if (limits.unparent === false) return assert.throws(() => tracker.setParent(issue, null), notYet);

    tracker.setParent(issue, null);
    assert.equal(tracker.relations(issue).parent, null);
    assert.deepEqual(tracker.relations(other).children, []);
  });

  test(`${name}: lists the people who can be mentioned or assigned, in the contract's shape`, (t) => {
    const { tracker } = make(t);
    const people = tracker.members();

    assert.ok(people.length > 0);
    assert.ok(
      people.every(
        (p) =>
          typeof p.id === "string" &&
          p.id !== "" &&
          typeof p.name === "string" &&
          typeof p.label === "string" &&
          (p.email === undefined || typeof p.email === "string"),
      ),
    );
    assert.equal(typeof tracker.textMentions, "boolean");
  });

  test(`${name}: ${writable ? "assigns and unassigns people, and mentions one in a comment" : "refuses to assign"}`, (t) => {
    const { tracker, issue } = make(t);
    const someone = tracker.members().at(-1)!.id;

    if (writable) {
      assert.ok(tracker.assign(issue, { add: [someone], remove: [] }).includes(someone));
      assert.ok(!tracker.assign(issue, { add: [], remove: [someone] }).includes(someone));
      assert.match(tracker.comment(issue, "For you.", [someone]).url, /^https:\/\//);
    } else {
      assert.throws(() => tracker.assign(issue, { add: [someone], remove: [] }), LthError);
    }
  });

  test(`${name}: ${writable ? "posts a comment exactly as given" : "refuses to write"}`, (t) => {
    const { tracker, issue, posted } = make(t);
    const body = "exact text\n\nwith `code` and a trailing space ";

    if (writable) {
      assert.match(tracker.comment(issue, body).url, /^https:\/\//);

      if (posted) assert.equal(posted(), body);
    } else {
      assert.throws(() => tracker.comment(issue, body), LthError);
    }
  });
}

conformance(
  "github",
  (t) => {
    const s = standIns(t, withSecond({ ...ghState(150), milestones: { "owner/repo": [{ title: "v0.1", number: 1 }] } }));
    const env = withStandIns(isolatedEnv(tempDir(t)), s);

    const posted = () => {
      const state = JSON.parse(readFileSync(s.stateFile, "utf8")) as ReturnType<typeof ghState>;

      return state.issues["owner/repo#6"].comments.at(-1)?.body;
    };

    const created = (id: string) => {
      const state = JSON.parse(readFileSync(s.stateFile, "utf8")) as {
        issues: Record<string, { title: string; body: string; labels: string[] } | undefined>;
      };
      const issue = state.issues[`owner/repo#${id}`];

      return issue && { title: issue.title, body: issue.body, labels: issue.labels };
    };

    return {
      tracker: githubTracker({ host: "github.com", repo: "owner/repo", env }),
      issue: "6",
      other: "8",
      comments: 150,
      posted,
      created,
    };
  },
  true,
);

conformance(
  "clickup",
  (t) => {
    const state = clickupState();

    state.tasks.push({ ...state.tasks[0]!, id: "86c8", custom_id: "PD-8", url: "https://app.clickup.com/t/86c8", comments: [] });

    const { env, read } = clickupEnv(t, clickup.port, state);
    const tracker = clickupTracker({ workspace: "W1", list: "L1", statuses: { "in-progress": "in progress", done: "done" }, env });
    const posted = () => read().tasks[0]!.comments.at(-1)?.comment_text;

    const created = (id: string) => {
      const task = read().tasks.find((x) => x.custom_id === id || x.id === id);

      return task && { title: task.name, body: task.markdown_description ?? "", labels: task.tags.map((g) => g.name) };
    };

    return { tracker, issue: "PD-7", other: "PD-8", comments: 30, posted, created };
  },
  true,
  { forge: false, milestones: false, unparent: false },
);

conformance(
  "external, read-only",
  (t) => {
    const env = withStandIns(isolatedEnv(tempDir(t)), standIns(t), { STANDIN_READONLY: "1" });

    return { tracker: toolTracker("standin", env), issue: "7", other: "9", comments: 1 };
  },
  false,
);

conformance(
  "external, writable",
  (t) => {
    const env = withStandIns(isolatedEnv(tempDir(t)), standIns(t), { STANDIN_RELATIONS: join(tempDir(t), "relations.json") });

    return { tracker: toolTracker("standin", env), issue: "7", other: "9", comments: 1 };
  },
  true,
);

test("github: no login is an error with the way to log in", (t) => {
  const env = withStandIns(isolatedEnv(tempDir(t)), standIns(t, { ...ghState(1), loggedIn: false }));

  assert.throws(
    () => githubTracker({ host: "github.com", repo: "owner/repo", env }).viewer(),
    (e: unknown) => e instanceof LthError && /gh auth login/.test(e.hint),
  );
});

test("external: an answer outside the contract is refused, naming what is wrong", (t) => {
  const env = withStandIns(isolatedEnv(tempDir(t)), standIns(t), { STANDIN_BROKEN: "1" });

  assert.throws(() => checkIssue(toolTracker("standin", env).fetchIssue("7")), /issue\.id is not text|not the contract/);
});

test("external: a missing executable says which one and how to provide it", (t) => {
  const env = isolatedEnv(tempDir(t));

  assert.throws(
    () => toolTracker("nowhere", env).viewer(),
    (e: unknown) => e instanceof LthError && /lth-tool-nowhere/.test(e.message),
  );
});

test("external: capabilities and viewer outside the contract are refused too", (t) => {
  const env = withStandIns(isolatedEnv(tempDir(t)), standIns(t), { STANDIN_BROKEN: "1" });
  const tracker = toolTracker("standin", env);

  assert.throws(() => tracker.readOnly, /not the contract/);
  assert.throws(() => tracker.viewer(), /not the contract/);
  assert.throws(
    () => tracker.fetchIssue("7"),
    (e: unknown) => e instanceof LthError && /not the contract/.test(e.message),
  );
});

test("github: an issue with comments over the default output buffer is read whole", (t) => {
  const state = ghState(600);

  for (const c of state.issues["owner/repo#6"].comments) c.body = "y".repeat(3000);

  const env = withStandIns(isolatedEnv(tempDir(t)), standIns(t, state));

  assert.equal(githubTracker({ host: "github.com", repo: "owner/repo", env }).fetchIssue("6").comments.length, 600);
});

test("external: a large answer is read whole", (t) => {
  const env = withStandIns(isolatedEnv(tempDir(t)), standIns(t), { STANDIN_BIG: "1" });

  assert.equal(toolTracker("standin", env).fetchIssue("7").comments.length, 600);
});

test("external: a post that times out says the comment may already be on the issue", (t) => {
  const env = withStandIns(isolatedEnv(tempDir(t)), standIns(t), { STANDIN_SLOW_POST: "1", LTH_TOOL_TIMEOUT_MS: "300" });

  assert.throws(
    () => toolTracker("standin", env).comment("7", "x"),
    (e: unknown) => e instanceof LthError && /may have posted/.test(e.hint),
  );
});

test("github: a repo's visibility comes from GitHub, an internal one counts as public, and an error is unknown", (t) => {
  const s = standIns(t, { ...ghState(1), visibility: { "owner/repo": "private", "owner/inner": "internal" } });
  const env = withStandIns(isolatedEnv(tempDir(t)), s);
  const of = (repo: string) => githubTracker({ host: "github.com", repo, env }).visibility();

  assert.equal(of("owner/repo"), "private");
  assert.equal(of("owner/inner"), "public");
  assert.equal(of("owner/gone"), "unknown");
});

test("external: an adapter that answers repo.visibility is believed; one that does not is unknown", (t) => {
  const s = standIns(t);

  assert.equal(toolTracker("standin", withStandIns(isolatedEnv(tempDir(t)), s, { STANDIN_VISIBILITY: "private" })).visibility(), "private");
  assert.equal(toolTracker("standin", withStandIns(isolatedEnv(tempDir(t)), s)).visibility(), "unknown");
  assert.equal(
    toolTracker("standin", withStandIns(isolatedEnv(tempDir(t)), s, { STANDIN_VISIBILITY: "sideways" })).visibility(),
    "unknown",
  );
});

test("github: a status is one status/* label, replacing the one before, and setting it twice changes nothing", (t) => {
  const state = ghState(1);

  state.issues["owner/repo#6"].labels = ["type/feature", "status/ready-for-agent"];

  const s = standIns(t, state);
  const tracker = githubTracker({ host: "github.com", repo: "owner/repo", env: withStandIns(isolatedEnv(tempDir(t)), s) });
  const labels = () => (JSON.parse(readFileSync(s.stateFile, "utf8")) as ReturnType<typeof ghState>).issues["owner/repo#6"].labels;

  tracker.setStatus("6", "in-progress");
  assert.deepEqual(labels(), ["type/feature", "status/in-progress"]);

  tracker.setStatus("6", "in-progress");
  assert.deepEqual(labels(), ["type/feature", "status/in-progress"]);

  assert.throws(() => tracker.setStatus("6", "../x"), /not a status/);
});

test("github: a status label past the first page of labels is replaced too", (t) => {
  const state = ghState(1);

  state.issues["owner/repo#6"].labels = [...Array.from({ length: 120 }, (_, i) => `l${i}`), "status/ready-for-agent"];

  const s = standIns(t, state);
  const tracker = githubTracker({ host: "github.com", repo: "owner/repo", env: withStandIns(isolatedEnv(tempDir(t)), s) });

  tracker.setStatus("6", "in-progress");

  const labels = (JSON.parse(readFileSync(s.stateFile, "utf8")) as ReturnType<typeof ghState>).issues["owner/repo#6"].labels;

  assert.deepEqual(
    labels.filter((l) => l.startsWith("status/")),
    ["status/in-progress"],
  );
});

const ghForge = (t: T, extra: Partial<ReturnType<typeof ghState>> & Record<string, unknown> = {}) => {
  const s = standIns(t, { ...ghState(1), ...extra });

  return { s, forge: githubTracker({ host: "github.com", repo: "owner/repo", env: withStandIns(isolatedEnv(tempDir(t)), s) }) };
};

test("github: a pull request opens as given, is assigned, and is found again by its branch; merged reads as merged", (t) => {
  const { s, forge } = ghForge(t);
  const opened = forge.createPullRequest({
    title: "feat(x): y",
    body: "b",
    head: "feat/1-x",
    base: "main",
    draft: false,
    assignee: "jroe",
  });
  const state = () => JSON.parse(readFileSync(s.stateFile, "utf8"));

  assert.equal(opened.assigned, true);
  assert.deepEqual(state().pulls["owner/repo"][0].assignees, ["jroe"]);
  assert.equal(forge.pullRequest("feat/1-x")?.state, "open");
  assert.equal(forge.pullRequest("feat/other"), undefined);
});

test("github: checks come from check runs and commit statuses, typed", (t) => {
  const sha = "b".repeat(40);
  const { forge } = ghForge(t, {
    checkRuns: {
      [sha]: [
        { name: "test", status: "completed", conclusion: "success", completed_at: "2026-12-01T10:05:00Z" },
        { name: "lint", status: "in_progress", conclusion: null },
        { name: "e2e", status: "completed", conclusion: "timed_out" },
        { name: "docs", status: "completed", conclusion: "skipped" },
      ],
    },
    statuses: { [sha]: [{ context: "ci/legacy", state: "error", updated_at: "2026-12-01T10:07:00Z" }] },
  });

  assert.deepEqual(
    forge.checks(sha).map((c) => `${c.name}:${c.state}`),
    ["test:success", "lint:pending", "e2e:failure", "docs:skipped", "ci/legacy:failure"],
  );
  // When each settled, for lth metrics' CI waits: a finished run's completion, a settled status's last update.
  assert.deepEqual(
    forge.checks(sha).map((c) => c.completedAt),
    ["2026-12-01T10:05:00.000Z", undefined, undefined, undefined, "2026-12-01T10:07:00.000Z"],
  );
});

test("github: a retarget moves an open pull request onto another base; a missing one is an error", (t) => {
  const pull = {
    number: 101,
    title: "x",
    body: "",
    head: "feat/7-x",
    base: "feat/6-y",
    draft: false,
    sha: "f".repeat(40),
    state: "open",
    merged: false,
    assignees: [],
  };
  const { s, forge } = ghForge(t, { pulls: { "owner/repo": [pull] } });

  forge.retarget("101", "main");

  assert.equal(JSON.parse(readFileSync(s.stateFile, "utf8")).pulls["owner/repo"][0].base, "main");
  assert.throws(() => forge.retarget("999", "main"), LthError);
});

test("github: a compare gives the base's last commit and how far behind the head is; an unknown one says nothing", (t) => {
  const head = "d".repeat(40);
  const { forge } = ghForge(t, { compares: { [`owner/repo@main...${head}`]: { sha: "e".repeat(40), behindBy: 3 } } });

  assert.deepEqual(forge.compare("main", head), { baseSha: "e".repeat(40), behindBy: 3 });
  assert.equal(forge.compare("dev", head), undefined);
});

test("github: a pull request's files come from the compare, a rename by both names; past GitHub's 300, or unknown, it cannot say", (t) => {
  const head = "d".repeat(40);
  const many = Array.from({ length: 300 }, (_, i) => ({ filename: `f${i}.ts` }));
  const { forge } = ghForge(t, {
    compares: {
      [`owner/repo@main...${head}`]: {
        sha: "e".repeat(40),
        behindBy: 0,
        files: [{ filename: "docs/a.md" }, { filename: "src/new.ts", previous_filename: "src/old.ts" }],
      },
      [`owner/repo@big...${head}`]: { sha: "e".repeat(40), behindBy: 0, files: many },
    },
  });

  assert.deepEqual(forge.changedFiles("main", head), ["docs/a.md", "src/new.ts", "src/old.ts"]);
  assert.equal(forge.changedFiles("big", head), undefined);
  assert.equal(forge.changedFiles("dev", head), undefined);
});

test("github: a rerun starts again only the failed jobs of the commit's failed runs", (t) => {
  const sha = "d".repeat(40);
  const { s, forge } = ghForge(t, {
    actionRuns: {
      [sha]: [
        { id: 1, status: "completed", conclusion: "failure" },
        { id: 2, status: "completed", conclusion: "success" },
        { id: 3, status: "in_progress", conclusion: null },
        { id: 4, status: "completed", conclusion: "timed_out" },
      ],
    },
  });

  assert.equal(forge.rerunFailed(sha), 2);
  assert.deepEqual(JSON.parse(readFileSync(s.stateFile, "utf8")).reruns, [1, 4]);
  assert.equal(forge.rerunFailed("a".repeat(40)), 0);
});

test("github: a run GitHub refuses to start again does not hide the ones it started; all refused is an error", (t) => {
  const sha = "d".repeat(40);
  const runs = [
    { id: 1, status: "completed", conclusion: "startup_failure" },
    { id: 2, status: "completed", conclusion: "failure" },
  ];

  assert.equal(ghForge(t, { actionRuns: { [sha]: runs }, refuseRerun: [1] }).forge.rerunFailed(sha), 1);
  assert.throws(() => ghForge(t, { actionRuns: { [sha]: runs }, refuseRerun: [1, 2] }).forge.rerunFailed(sha), /could not start/);
});

test("github: required checks come from branch protection, and an unprotected branch says nothing", (t) => {
  const { forge } = ghForge(t, { protection: { "owner/repo@main": ["test"] } });

  assert.deepEqual(forge.requiredChecks("main"), ["test"]);
  assert.equal(forge.requiredChecks("dev"), undefined);
});

test("github: closing an issue twice closes it once", (t) => {
  const { forge } = ghForge(t);

  assert.equal(forge.closeIssue("6"), "closed");
  assert.equal(forge.closeIssue("6"), "already");
});

test("github: commit statuses are read over every page", (t) => {
  const sha = "c".repeat(40);
  const statuses = Array.from({ length: 130 }, (_, i) => ({ context: `s${i}`, state: "success" }));
  const { forge } = ghForge(t, { statuses: { [sha]: statuses } });

  assert.equal(forge.checks(sha).length, 130);
});

test("github: a mention is an @login before the text, assignees go by login, and a malformed login never reaches GitHub", (t) => {
  const { s, forge } = ghForge(t);
  const state = () => JSON.parse(readFileSync(s.stateFile, "utf8"));

  forge.comment("6", "Review please.", ["someone-else"]);
  assert.equal(state().issues["owner/repo#6"].comments.at(-1).body, "@someone-else\n\nReview please.");

  assert.deepEqual(forge.assign("6", { add: ["jroe", "stranger"], remove: [] }), ["jroe"]);
  assert.throws(() => forge.assign("6", { add: ["x y"], remove: [] }), /not a GitHub login/);
  assert.throws(() => forge.comment("6", "x", ["@evil"]), /not a GitHub login/);
});

test("github: an issue created with assignees says who GitHub assigned, which may be nobody", (t) => {
  const { forge } = ghForge(t);

  assert.deepEqual(forge.createIssue({ title: "x", body: "b", labels: [], assignees: ["jroe"] }).assignees, ["jroe"]);
  assert.deepEqual(
    ghForge(t, { dropAssignees: true }).forge.createIssue({ title: "x", body: "b", labels: [], assignees: ["jroe"] }).assignees,
    [],
  );
});

test("github: a name read as . or .. in a request path is refused before any request: a label, a base branch or the repo", (t) => {
  const s = standIns(t, { ...ghState(1), repoLabels: { "owner/repo": ["..", "."] } });
  const log = join(tempDir(t), "gh.log");
  const env = withStandIns(isolatedEnv(tempDir(t)), s, { FAKE_GH_LOG: log });
  const forge = githubTracker({ host: "github.com", repo: "owner/repo", env });
  const calls = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean) : []);

  for (const name of ["..", "."]) {
    assert.throws(() => forge.changeLabels("6", { add: [], remove: [name] }), /not a GitHub name/);
    assert.throws(() => forge.requiredChecks(name), /not a GitHub name/);
  }

  // A good name before a bad one is not removed either: every name is checked before the first request.
  assert.throws(() => forge.changeLabels("6", { add: [], remove: ["type/feature", ".."] }), /not a GitHub name/);

  assert.deepEqual(calls(), []);

  for (const repo of ["../repo", "owner/..", "owner/.", "owner/repo/x"]) {
    assert.throws(() => githubTracker({ host: "github.com", repo, env }), /not a GitHub repo/);
  }

  assert.deepEqual(calls(), []);
});

test("github: without its dependencies API, a blocker is a line in the body, read with its state", (t) => {
  const state = withSecond(ghState(1));

  state.issues["owner/repo#6"].body = "What\n\nBlocked by #8\nBlocked by #99";
  (state.issues as Record<string, { state: string }>)["owner/repo#8"]!.state = "closed";

  const env = withStandIns(isolatedEnv(tempDir(t)), standIns(t, { ...state, noDependencies: true }));
  const tracker = githubTracker({ host: "github.com", repo: "owner/repo", env });

  // #99 is not an issue of the repo: it blocks nothing.
  assert.deepEqual(tracker.relations("6").blockers, [{ id: "8", state: "closed" }]);
  // Recording it changes nothing: lathe writes the line, through the preview; a line naming no issue can still go.
  assert.equal(tracker.block("8", "6", false), "body");
  assert.equal(tracker.block("6", "99", true), "body");
  assert.throws(
    () => tracker.block("6", "99", false),
    (e: unknown) => e instanceof LthError && e.code === 3,
  );
});

test("github: blockers, a parent and children in another repo are left out", (t) => {
  const state = withSecond(ghState(1));
  const issues = state.issues as Record<string, Record<string, unknown>>;

  issues["other/repo#8"] = { ...issues["owner/repo#8"]!, title: "Elsewhere" };
  issues["owner/repo#6"]!.blockedBy = ["other/repo#8", "owner/repo#8"];
  issues["owner/repo#6"]!.parent = "other/repo#8";
  issues["other/repo#8"]!.parent = "owner/repo#6";

  const env = withStandIns(isolatedEnv(tempDir(t)), standIns(t, state));

  assert.deepEqual(githubTracker({ host: "github.com", repo: "owner/repo", env }).relations("6"), {
    blockers: [{ id: "8", state: "open" }],
    parent: null,
    children: [],
  });
});

test("external: an adapter without relations says so as its own error", (t) => {
  const env = withStandIns(isolatedEnv(tempDir(t)), standIns(t), { STANDIN_NO_RELATIONS: "1" });

  assert.throws(
    () => toolTracker("standin", env).relations("7"),
    (e: unknown) => e instanceof LthError && /issue\.relations/.test(e.message),
  );
});

test("clickup: a blocker, parent or subtask in another list, or one the token cannot see, is left out", (t) => {
  const state = clickupState(0);
  const base = state.tasks[0]!;

  state.lists.L2 = { statuses: ["to do"], closed: [] };
  state.tasks.push(
    { ...base, id: "86c8", custom_id: "PD-8", list: "L2", parent: "86c7", comments: [] },
    { ...base, id: "86c9", custom_id: "PD-9", comments: [] },
  );
  base.dependsOn = ["86c8", "86c9", "86gone"];
  base.parent = "86c8";

  const { env } = clickupEnv(t, clickup.port, state);
  const tracker = clickupTracker({ workspace: "W1", list: "L1", statuses: {}, env });

  assert.deepEqual(tracker.relations("PD-7"), { blockers: [{ id: "PD-9", state: "open" }], parent: null, children: [] });

  // Recorded there, it would never be shown: refused.
  const outside = (e: unknown) => e instanceof LthError && e.code === 3 && /not in the repo's ClickUp list/.test(e.message);

  assert.throws(() => tracker.block("PD-9", "PD-8", false), outside);
  assert.throws(() => tracker.relations("PD-8"), outside, "what lth issue create checks before its preview");
  assert.throws(() => tracker.setParent("PD-9", "PD-8"), outside);
});

test("clickup: a dependency names both tasks by their raw ids, never a custom id beside a raw one", (t) => {
  const state = clickupState(0);

  state.tasks.push({ ...state.tasks[0]!, id: "86c9", custom_id: "PD-9", comments: [] });

  const { env, read } = clickupEnv(t, clickup.port, state);
  const tracker = clickupTracker({ workspace: "W1", list: "L1", statuses: {}, env });

  tracker.block("PD-7", "PD-9", false);
  tracker.block("PD-7", "PD-9", true);

  const asked = read().requests.filter((r) => r.path.includes("/dependency"));

  assert.deepEqual(
    asked.map((r) => [r.method, r.path, r.body]),
    [
      ["POST", "task/86c7/dependency", { depends_on: "86c9" }],
      ["DELETE", "task/86c7/dependency?depends_on=86c9", undefined],
    ],
  );
});
