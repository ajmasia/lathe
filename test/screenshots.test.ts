import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { keepView, placeScreenshots, screenshotsOf } from "../src/screenshots.ts";
import { githubTracker } from "../src/trackers/github.ts";
import { toolTracker } from "../src/trackers/tool.ts";
import { appendEvent } from "../src/task.ts";
import { cycle, prBody } from "./harness.ts";
import { isolatedEnv, tempDir } from "./helpers.ts";
import { ghState, standIns, withStandIns } from "./trackers.ts";

type T = Parameters<typeof cycle>[0];

const PNG = "\x89PNG\r\n\x1a\n";
const ASSET = "https://github.com/user-attachments/assets/";

/** Saves a screenshot in a task's folder, as lth capture leaves it. */
function shoot(dir: string, name: string, picture = name) {
  mkdirSync(join(dir, "screenshots"), { recursive: true });
  writeFileSync(join(dir, "screenshots", `${name}.png`), PNG + picture, "latin1");
}

/** Task 6 ready for its pull request, its change (`a.txt`) being the repo's interface. */
function uiTask(t: T) {
  const c = cycle(t);

  c.config("ui.paths", "*.txt");
  c.ready();
  c.review("ui");

  return { ...c, shoot: (name: string, picture?: string) => shoot(c.dir(), name, picture) };
}

const withHome = prBody().replace("What changed.", "What changed.\n\n![The new home page](home.png)");

test("lth pr create shows each screenshot with its path and what it shows, then uploads them into the description, never into the repo", (t) => {
  const c = uiTask(t);

  c.shoot("home");
  c.shoot("team-settings");
  // As lth capture keeps it: the view a screenshot was taken at.
  keepView(c.dir(), "home", { width: 375, scheme: "dark" });

  const preview = c.pr({ body: withHome });

  assert.equal(preview.code, 3, JSON.stringify(preview));
  assert.deepEqual(preview.data.screenshots, [
    { name: "home", path: join(c.dir(), "screenshots", "home.png"), shows: "The new home page", width: 375, scheme: "dark", upload: true },
    {
      name: "team-settings",
      path: join(c.dir(), "screenshots", "team-settings.png"),
      shows: "team settings",
      width: 1280,
      scheme: "light",
      upload: true,
    },
  ]);
  assert.match(preview.data.body, /## Screenshots\n\n!\[team settings\]\(team-settings\.png\)\n\n## Risk/);
  assert.equal(preview.data.body.match(/home\.png/g).length, 1, "one the author placed is not added again");
  assert.equal(c.mem.uploads.files.length, 0, "a preview uploads nothing");

  const head = c.head();
  const opened = c.pr({ body: withHome, approve: preview.data.hash });

  assert.equal(opened.code, 0, JSON.stringify(opened));
  assert.equal(opened.data.warning, undefined);
  assert.deepEqual(
    c.mem.uploads.files.map((f) => [f.name, f.bytes]),
    [
      ["home.png", `${PNG}home`],
      ["team-settings.png", `${PNG}team-settings`],
    ],
  );
  assert.equal(c.mem.pulls[0]!.body, preview.data.body.replace("(home.png)", `(${ASSET}1)`).replace("(team-settings.png)", `(${ASSET}2)`));
  assert.equal(c.head(), head);
});

test("a changed, added or removed screenshot voids the approval of a pull request and of an edit", (t) => {
  const c = uiTask(t);

  c.shoot("home");

  const { hash } = c.pr().data;

  c.shoot("home", "another picture");
  assert.equal(c.pr({ approve: hash }).code, 3);

  c.shoot("home");
  c.shoot("second");
  assert.equal(c.pr({ approve: hash }).code, 3);
  assert.equal(c.mem.pulls.length + c.mem.uploads.files.length, 0);

  rmSync(join(c.dir(), "screenshots", "second.png"));
  assert.equal(c.pr({ approve: hash }).code, 0);

  c.shoot("home", "retaken");

  const edit = c.edit({ title: "feat(forge): later" });

  c.shoot("home", "retaken again");
  assert.equal(c.edit({ title: "feat(forge): later", approve: edit.data.hash }).code, 3);
  assert.equal(c.mem.uploads.files.length, 1);
});

test("lth pr edit uploads only the new and changed screenshots, each in its place", (t) => {
  const c = uiTask(t);

  c.shoot("home");
  c.shoot("list");
  assert.equal(c.pr({ body: withHome, approve: c.pr({ body: withHome }).data.hash }).code, 0);

  const title = { title: "feat(forge): later" };
  const same = c.edit(title);

  assert.equal(same.data.screenshots[0].url, `${ASSET}1`);
  assert.equal(c.edit({ ...title, approve: same.data.hash }).code, 0);
  assert.equal(c.mem.uploads.files.length, 2, "an unchanged one is not uploaded again");
  assert.equal(c.edit({ body: withHome }).data.edited, false, "its own description says the same");
  assert.equal(c.pr({ title: title.title, body: withHome }).data.textDiffers, undefined);

  c.shoot("home", "retaken");
  c.shoot("menu");
  assert.deepEqual(c.pr({ title: title.title, body: withHome }).data.textDiffers.parts, ["description"]);

  // Only the title given: the retaken picture still takes the old one's place.
  const change = { title: "feat(forge): last" };
  const preview = c.edit(change);

  assert.deepEqual(
    preview.data.screenshots.map((s: { name: string; upload?: boolean }) => [s.name, s.upload]),
    [
      ["home", true],
      ["list", undefined],
      ["menu", true],
    ],
  );
  assert.equal(c.edit({ ...change, approve: preview.data.hash }).code, 0);

  const { body } = c.mem.pulls[0]!;

  assert.deepEqual(
    [...body.matchAll(/!\[([^\]]+)\]\(([^)]+)\)/g)].map((m) => [m[1], m[2]]),
    [
      ["The new home page", `${ASSET}3`],
      ["list", `${ASSET}2`],
      ["menu", `${ASSET}4`],
    ],
  );
  assert.equal(body.match(/## Screenshots/g)!.length, 1);
});

test("a change to the interface without screenshots opens nothing and says how to take them, or which env settings the repo lacks", (t) => {
  const c = uiTask(t);
  const bare = c.pr();

  assert.equal(bare.code, 3);
  assert.deepEqual(bare.data, { files: ["a.txt"], unset: ["env.url", "env.up"] });
  assert.match(bare.hint!, /lth config set env\.url .*lth config set env\.up /);

  c.config("env.url", "http://localhost:3000");
  c.config("env.up", "npm run dev");

  const refused = c.pr();

  assert.deepEqual(refused.data, { files: ["a.txt"] });
  assert.match(refused.hint!, /lth env up '6'.*lth capture '6' <path> --name/);
  assert.equal(c.mem.pulls.length, 0);

  c.config("ui.paths", "views/**");
  assert.ok(c.pr().data.hash, "a change outside the interface needs none");
});

test("a later push that touches the interface needs its screenshots before the open pull request is taken back", (t) => {
  const c = cycle(t);

  c.ready();
  c.review("ui");
  assert.equal(c.pr({ approve: c.pr().data.hash }).code, 0);
  c.config("ui.paths", "*.txt");
  assert.deepEqual(c.pr().data.files, ["a.txt"]);

  shoot(c.dir(), "home");

  // The ui.paths changed since the task started: the user sees it once before it goes back to review (ADR 0039).
  const changed = c.pr();

  assert.equal(changed.code, 3);
  assert.deepEqual(changed.data.uiPathsChanged.now, ["*.txt"]);
  assert.equal(c.pr({ approve: changed.data.hash }).code, 0);

  assert.equal(c.pr().code, 0);
  assert.deepEqual(c.pr().data.textDiffers.parts, ["description"]);
});

test("a forge without attachments is said, and neither a pull request nor an edit is published", (t) => {
  const c = uiTask(t);

  c.mem.uploads.none = true;
  c.shoot("home");

  const r = c.pr();

  assert.equal(r.code, 3);
  assert.equal(r.data, undefined, "no preview to approve");
  assert.match(r.error!, /takes no attachments/);
  assert.equal(c.mem.pulls.length, 0);

  c.mem.uploads.none = false;
  assert.equal(c.pr({ approve: c.pr().data.hash }).code, 0);
  c.mem.uploads.none = true;

  assert.ok(c.edit({ title: "feat(forge): later" }).data.hash, "nothing to upload");
  c.shoot("home", "retaken");

  const before = structuredClone(c.mem.pulls);

  assert.match(c.edit({ title: "feat(forge): later" }).error!, /takes no attachments/);
  assert.deepEqual(c.mem.pulls, before);
});

test("a screenshot that failed to upload is said, the pull request being open, and an edit uploads it", (t) => {
  const c = uiTask(t);

  c.shoot("home");
  c.shoot("list");
  c.mem.uploads.fail.push("list.png");

  const opened = c.pr({ approve: c.pr().data.hash });

  assert.equal(opened.code, 0);
  assert.equal(c.state().state, "in_review");
  assert.match(opened.data.warning, /not seen in the pull request: list \(list\.png: upload failed\)/);

  c.mem.uploads.fail.length = 0;

  const again = c.edit({ body: prBody() });

  assert.equal(c.edit({ body: prBody(), approve: again.data.hash }).data.warning, undefined);
  assert.deepEqual(
    c.mem.uploads.files.map((f) => f.name),
    ["home.png", "list.png"],
  );
  assert.doesNotMatch(c.mem.pulls[0]!.body, /\.png/);
});

test("an edit whose first upload fails says the description did not change, never that it was edited", (t) => {
  const c = uiTask(t);

  c.shoot("home");
  assert.equal(c.pr({ approve: c.pr().data.hash }).code, 0);

  const old = c.mem.pulls[0]!.body;
  const change = { title: "feat(forge): later", body: prBody().replace("What changed.", "Rewritten.") };

  c.shoot("home", "retaken");
  c.mem.uploads.fail.push("home.png");

  const failed = c.edit({ ...change, approve: c.edit(change).data.hash });

  assert.equal(failed.code, 3);
  assert.deepEqual([failed.data.edited, failed.data.titleChanged], [false, true]);
  assert.match(failed.error!, /description did not change.*home\.png: upload failed/);
  assert.equal(c.mem.pulls[0]!.body, old);
  assert.doesNotMatch(c.events(), /"event":"pr-edited"/);

  c.mem.uploads.fail.length = 0;

  const again = c.edit({ ...change, approve: c.edit(change).data.hash });

  assert.deepEqual([again.code, again.data.edited, again.data.warning], [0, true, undefined]);
  assert.match(c.mem.pulls[0]!.body, /Rewritten\./);
});

test("a description that names a picture the task does not have is refused, naming it, on create and on edit", (t) => {
  const c = uiTask(t);

  c.shoot("home");

  const naming = (file: string) => prBody().replace("What changed.", `![x](${file})`);

  for (const file of ["list.png", "./hme.png", "Home.png", "screenshots/home.png"]) {
    const r = c.pr({ body: naming(file) });

    assert.equal(r.code, 3);
    assert.equal(r.data, undefined, "no preview to approve");
    assert.ok(r.error!.includes(file), r.error);
  }

  for (const fine of ["https://example.com/list.png", "home.png"]) assert.ok(c.pr({ body: naming(fine) }).data.hash, fine);

  assert.equal(c.pr({ approve: c.pr().data.hash }).code, 0);

  const before = structuredClone(c.mem.pulls);

  assert.match(c.edit({ body: naming("list.png") }).error!, /list\.png/);
  assert.deepEqual(c.mem.pulls, before);

  // With no screenshot at all, too.
  const none = tempDir(t);

  assert.throws(() => placeScreenshots(none, naming("list.png"), []), /list\.png/);
  assert.equal(placeScreenshots(none, "`![x](list.png)`", []).body, "`![x](list.png)`", "one in code is text");
});

test("only a picture lth capture could have saved is uploaded", (t) => {
  const dir = tempDir(t);
  const folder = join(dir, "screenshots");

  assert.deepEqual(screenshotsOf(dir), []);
  shoot(dir, "home");
  writeFileSync(join(folder, ".next.123.png"), "being taken");
  assert.deepEqual(
    screenshotsOf(dir).map((s) => s.name),
    ["home"],
  );

  const secret = join(dir, "secret");

  writeFileSync(secret, PNG, "latin1");

  for (const [name, put] of [
    ["notes.txt", (f: string) => writeFileSync(f, PNG, "latin1")],
    ["Two words.png", (f: string) => writeFileSync(f, PNG, "latin1")],
    ["text.png", (f: string) => writeFileSync(f, "text")],
    ["link.png", (f: string) => symlinkSync(secret, f)],
    ["large.png", (f: string) => writeFileSync(f, Buffer.concat([Buffer.from(PNG, "latin1"), Buffer.alloc(10 * 1024 * 1024)]))],
  ] as const) {
    put(join(folder, name));
    assert.throws(() => screenshotsOf(dir), /not a screenshot/, name);
    rmSync(join(folder, name));
  }
});

test("a screenshot named only where no reader sees it is still added, where one does", (t) => {
  const dir = tempDir(t);

  shoot(dir, "home");

  const place = (body: string) => placeScreenshots(dir, body, screenshotsOf(dir)).body;
  const added = "![home](home.png)";

  for (const hidden of ["<!-- ![x](home.png) -->", "```\n![x](home.png)\n```", "`![x](home.png)`"])
    assert.equal(place(`## A\n\n${hidden}\n`), `## A\n\n${hidden}\n\n## Screenshots\n\n${added}\n`);

  // Never after a comment left open, which would hide it.
  assert.equal(place("## A\n\n<!-- open\n"), `## A\n\n## Screenshots\n\n${added}\n\n<!-- open\n`);
  // The repo's template may have the section.
  assert.equal(place("### Screenshots\n\n## B\n"), `### Screenshots\n\n${added}\n\n## B\n`);
  assert.equal(place("![x](./home.png)\n"), "![x](./home.png)\n");

  appendEvent(dir, { event: "screenshots-uploaded", files: [{ name: "home", sha: screenshotsOf(dir)[0]!.sha, url: `${ASSET}1` }] });
  assert.equal(place("![x](./home.png)\n"), `![x](${ASSET}1)\n`);
});

test("github: attachments go with gh --attach on create and edit, a failed one said, and an old gh or an Enterprise Server takes none", (t) => {
  const s = standIns(t, ghState(1));
  const env = withStandIns(isolatedEnv(tempDir(t)), s);
  const forge = githubTracker({ host: "github.com", repo: "owner/repo", env });
  const state = () => JSON.parse(readFileSync(s.stateFile, "utf8"));
  const dir = tempDir(t);
  const attachments = { dir, files: ["home.png", "list.png"] };

  writeFileSync(join(dir, "home.png"), "home");
  writeFileSync(join(dir, "list.png"), "list");
  assert.equal(forge.noAttachments(), undefined);

  const pr = { title: "--x", body: "![a](home.png) ![b](list.png)", head: "feat/1-x", base: "main", draft: true, assignee: "jroe" };

  assert.deepEqual(forge.createPullRequest({ ...pr, attachments }), {
    number: "100",
    url: "https://github.com/owner/repo/pull/100",
    assigned: true,
  });
  assert.deepEqual(forge.pullRequestText("feat/1-x"), { title: "--x", body: `![a](${ASSET}1) ![b](${ASSET}2)` });
  assert.equal(forge.pullRequest("feat/1-x")!.draft, true);
  assert.deepEqual(state().uploaded, ["home", "list"]);

  writeFileSync(s.stateFile, JSON.stringify({ ...state(), failUpload: "./list.png" }));

  const { uploadProblem } = forge.editPullRequest("100", { title: "y", body: pr.body, attachments });

  assert.match(uploadProblem!, /failed to upload \.\/list\.png/);
  assert.deepEqual(forge.pullRequestText("feat/1-x"), { title: "y", body: `![a](${ASSET}3) ![b](list.png)` });
  assert.throws(
    () => forge.createPullRequest({ ...pr, head: "feat/2-x", attachments: { dir, files: ["list.png"] } }),
    /no pull request was created/,
  );

  writeFileSync(s.stateFile, JSON.stringify({ ...state(), oldGh: true }));
  assert.match(forge.noAttachments()!.hint, /update gh/);
  assert.ok(githubTracker({ host: "github.example.com", repo: "owner/repo", env }).noAttachments());
  assert.ok(toolTracker("standin", env).noAttachments(), "an external adapter carries text only");
});
