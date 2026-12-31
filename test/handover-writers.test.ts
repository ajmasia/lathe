import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { githubTracker } from "../src/trackers/github.ts";
import { toolTracker } from "../src/trackers/tool.ts";
import { setup } from "./cycle.ts";
import { git, isolatedEnv, lth, tempDir } from "./helpers.ts";
import { ghState, standIns, withStandIns } from "./trackers.ts";

/** Who can write, as each adapter answers it, and the handover's commands through the `lth` process. */

test("GitHub says who can write by their permission, and nothing when it refuses to say", (t) => {
  const permissions = { ana: "write", boss: "admin", reader: "read", stranger: "none" };
  const env = withStandIns(isolatedEnv(tempDir(t)), standIns(t, { ...ghState(1), permissions }));
  const tracker = githubTracker({ host: "github.com", repo: "owner/repo", env });

  assert.deepEqual(
    ["ana", "boss", "reader", "stranger", "nobody-knows"].map((a) => tracker.canWrite(a)),
    [true, true, false, false, undefined],
  );
});

test("an external adapter's word is taken only as true or false; one without the operation cannot tell", (t) => {
  const env = withStandIns(isolatedEnv(tempDir(t)), standIns(t, ghState(1)));
  const knows = toolTracker("standin", { ...env, STANDIN_WRITERS: "ana" });

  assert.equal(knows.canWrite("ana"), true);
  assert.equal(knows.canWrite("stranger"), false);
  assert.equal(toolTracker("standin", env).canWrite("ana"), undefined);
});

test("one handover through lth: handed over, taken back, and a text accepted then turned down", (t) => {
  const c = setup(t);
  const run = (...args: string[]) => lth(c.repo, c.env, "work", ...args);
  const ssh = join(c.home, "ssh.sh");
  const bare = git(c.repo, c.env, "config", "remote.origin.pushurl");

  writeFileSync(ssh, `#!/bin/sh\nexec git upload-pack '${bare}'\n`, { mode: 0o755 });
  Object.assign(c.env, { GIT_SSH_COMMAND: ssh });

  run("start", "6");
  lth(c.repo, c.env, "judge", "criteria", "6");
  run("move", "6", "aligned");

  const { json } = run("handover", "6");
  const handed = run("handover", "6", "--approve", json.data.hash);

  assert.equal(handed.code, 0, handed.json.error);
  assert.equal(run("move", "6", "building").code, 3);

  const back = run("take", "6");

  assert.equal(back.json.data.back, true, back.json.error);

  const taken = run("take", "6", "--approve", back.json.data.hash);

  assert.equal(taken.code, 0, taken.json.error);
  assert.equal(run("move", "6", "building").code, 0);

  // Taking it back accepted what was shown with it; the user turns it down after.
  const accepted = (JSON.parse(readFileSync(join(c.taskDir, "state.json"), "utf8")).accepted as { kind: string; id: string }[]).find(
    (a) => a.kind === "agreement",
  )!;

  assert.equal(run("accept", "6", accepted.id, "--reject").code, 0);
  assert.match(run("accept", "6", accepted.id).json.hint!, /--approve/);
});
